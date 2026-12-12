import type { Context } from "@earendil-works/chord/context";
import { STELLA_FIRST_TOOLS } from "@stella/contracts/stella-first";
import type { JsonValue } from "@earendil-works/chord/json";
import { withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import path from "node:path";
import { AgentDoc, defineExtension, GenerationTask, hook, type Extension, type HookRegistration, type ToolRegistration, UsageDoc, type Wrap, wrapTool } from "@earendil-works/pi-durable";
import {
  CODE_AGENT_TOOLS,
  ORCHESTRATOR_CODE_AGENT_TOOLS,
  orchestratorBridgeThread,
  type CodeAgentToolSpec,
  registerCodeAgentToolBridge,
  workerCodeMode,
} from "@stella/contracts/worker-code-mode";
import {
  needsProviderToolSchemaNormalization,
  normalizeProviderToolInputSchema,
} from "@stella/runtime/kernel/tools/provider-tool-schema";
import { getToolArgumentPreparer } from "@stella/runtime/kernel/tools/argument-preparers";
import { toolCallHoldDetails, type ToolCallHold } from "@stella/contracts/long-tool-call";
import { watchToolCallAbandonment } from "../engine/abandoned-calls.ts";
import { StellaAgentDoc } from "./agent-doc.ts";
import { ANTIGRAVITY_CLI_PROVIDER_ID, CLAUDE_CODE_PROVIDER_ID } from "../engine/selection.ts";
import { CHATGPT_PROVIDER_ID } from "../provider/chatgpt.ts";
import { STELLA_PROVIDER_ID } from "../provider/stella.ts";
import type { TraceUpdate } from "@stella/contracts/backend/activity";
import { createTaskTracer, type TaskTracer } from "@stella/contracts/task-line";
import { CLAUDE_CODE_TASK_TOOLS, claudeTaskStepOps } from "@stella/runtime/kernel/integrations/claude-code-native-tools";
import { reactTool } from "./reactions.ts";

const WITHHELD_BY_PROVIDER: Readonly<Record<string, readonly string[]>> = {
  [CLAUDE_CODE_PROVIDER_ID]: ["web"],
  [ANTIGRAVITY_CLI_PROVIDER_ID]: ["web"],
  [CHATGPT_PROVIDER_ID]: ["web"],
};

const STELLA_MODEL_ONLY_TOOLS: ReadonlySet<string> = new Set(["connect_plan"]);

export const STELLA_ORCHESTRATOR_TOOLS = "stella-tools-orchestrator";
export const STELLA_AGENT_TOOLS = "stella-tools-agent";
/** The messages agent's tools (role `messages`): selected only by that agent, never by the host default. */
export const STELLA_MESSAGES_TOOLS = "stella-tools-messages";

export type StellaToolRole = "orchestrator" | "general" | "messages";

export const STELLA_HARNESS_TOOL_NAMES: ReadonlySet<string> = new Set([
  "spawn_agent",
  "send_message",
  "stop_agent",
  "Bash",
  "exec_command",
  "write_stdin",
  "apply_patch",
  "Write",
  "Edit",
  "Grep",
  "multi_tool_use_parallel",
  "NoResponse",
  "node_repl",
  "switch_to",
  "switch_destination",
]);

export type StellaToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  replay?: "safe" | "keyed" | "unsafe";
  codeOnly?: { searchTerms?: readonly string[] };
};

export type StellaToolCall = {
  role: StellaToolRole;
  name: string;
  callId: string;
  args: Record<string, unknown>;
  threadId?: string;
  cwd?: string;
  withheld?: readonly string[];
  agentTools?: readonly CodeAgentToolSpec[];
};

export type StellaToolOutcome = {
  content: (TextContent | ImageContent)[];
  details?: unknown;
  isError?: boolean;
};

export interface StellaToolHost {
  specs(role: StellaToolRole): readonly StellaToolSpec[];
  readsImages?: boolean;
  bridgeScope?: string;
  run(call: StellaToolCall, context: Context, onHeld?: (held: boolean) => void): Promise<StellaToolOutcome>;
  trace?(threadId: string, update: TraceUpdate): void;
}

const cloneJsonValue = (
  value: unknown,
  seen?: Set<object>,
): JsonValue | undefined => {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "bigint") {
    throw new TypeError("BigInt cannot be serialized as JSON");
  }
  if (typeof value !== "object") return undefined;
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : (JSON.parse(serialized) as JsonValue);
  }
  const active = seen ?? new Set<object>();
  if (active.has(value)) {
    throw new TypeError("Circular structure");
  }
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const out: JsonValue[] = new Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const entry = cloneJsonValue(value[i], active);
        out[i] = entry === undefined ? null : entry;
      }
      return out;
    }
    const out: Record<string, JsonValue> = {};
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      const entry = cloneJsonValue((value as Record<string, unknown>)[key], active);
      if (entry !== undefined) out[key] = entry;
    }
    return out;
  } finally {
    active.delete(value);
  }
};

const jsonDetails = (details: unknown): JsonValue | undefined => {
  if (details === undefined) return undefined;
  try {
    return cloneJsonValue(details);
  } catch {
    return undefined;
  }
};

/**
 * The schema the model is sent, and the check a call's arguments still pass.
 * Providers refuse different root keywords (OpenAI: a root `oneOf`, `not` or
 * `enum`; Anthropic: root combinators), and one refused tool fails the whole
 * request. A schema with any of them goes out loosened to one plain object,
 * and the call is checked against the original before it runs.
 */
type ToolSchema = ToolRegistration["parameters"];

const providerSchema = (
  spec: StellaToolSpec,
): Pick<ToolRegistration, "parameters" | "prepareArguments"> => {
  const repair = getToolArgumentPreparer(spec.name);
  if (!needsProviderToolSchemaNormalization(spec.parameters)) {
    return {
      parameters: spec.parameters as unknown as ToolSchema,
      ...(repair ? { prepareArguments: (args: unknown) => repair(args) as never } : {}),
    };
  }
  const original = { name: spec.name, description: spec.description, parameters: spec.parameters as unknown as ToolSchema };
  return {
    parameters: normalizeProviderToolInputSchema(spec.parameters) as unknown as ToolSchema,
    prepareArguments: (args) =>
      validateToolArguments(original, { type: "toolCall", id: "", name: spec.name, arguments: ((repair ? repair(args) : args) ?? {}) as Parameters<typeof validateToolArguments>[1]["arguments"] }),
  };
};

const meterStarts = new Map<string, { at: number; calls: number }>();

const compact = (tokens: number): string =>
  tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : String(tokens);

const workerMeter = async (
  api: Parameters<ToolRegistration["execute"]>[1],
  context: Context,
): Promise<string> => {
  const key = String(api.conversationId);
  const start = meterStarts.get(key) ?? { at: api.now(), calls: 0 };
  start.calls += 1;
  meterStarts.set(key, start);
  const usage = await api.snapshot(UsageDoc, api.conversationId, context).catch(() => undefined);
  let fresh = 0;
  let cached = 0;
  let output = 0;
  let cost = 0;
  for (const model of Object.values(usage?.models ?? {})) {
    fresh += (model.input ?? 0) + (model.cacheWrite ?? 0);
    cached += model.cacheRead ?? 0;
    output += model.output ?? 0;
    cost += model.cost?.total ?? 0;
  }
  const seconds = Math.max(0, Math.round((api.now() - start.at) / 1000));
  const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
  return `[meter · call ${start.calls} · ${elapsed} · in ${compact(fresh + cached)} (${compact(cached)} cached) · out ${compact(output)}${cost > 0 ? ` · $${cost.toFixed(2)}` : ""}]`;
};

const codeAgentToolSpecs = async (
  api: Parameters<ToolRegistration["execute"]>[1],
  names: readonly string[],
  context: Context,
): Promise<CodeAgentToolSpec[]> =>
  (await api.agent(context)).callable
    .filter((tool) => names.includes(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: JSON.parse(JSON.stringify(tool.parameters ?? {})) as Record<string, unknown>,
    }));

const register = (role: StellaToolRole, spec: StellaToolSpec, host: StellaToolHost): ToolRegistration => ({
  name: spec.name,
  description: spec.description,
  ...providerSchema(spec),
  replay: spec.replay === "safe" || spec.replay === "keyed" ? "safe" : "unsafe",
  async execute(args, api, context) {
    const agent = role !== "orchestrator" ? await api.snapshot(StellaAgentDoc, api.conversationId, context) : undefined;
    const provider =
      spec.name === STELLA_CODE_TOOL_NAME || STELLA_MODEL_ONLY_TOOLS.has(spec.name)
        ? (await api.snapshot(AgentDoc, api.conversationId, context).catch(() => undefined))?.model?.provider
        : undefined;
    if (STELLA_MODEL_ONLY_TOOLS.has(spec.name) && provider && provider !== STELLA_PROVIDER_ID) {
      return {
        output: [{ type: "text", text: "You already run on the user's own AI plan; there is nothing to connect." }],
        isError: true,
      };
    }
    const codeMode = workerCodeMode(role);
    const bridged =
      spec.name !== STELLA_CODE_TOOL_NAME ? [] : codeMode ? CODE_AGENT_TOOLS : role === "orchestrator" ? ORCHESTRATOR_CODE_AGENT_TOOLS : [];
    const agentTools = bridged.length > 0 ? await codeAgentToolSpecs(api, bridged, context).catch(() => undefined) : undefined;
    const bridgeThread =
      role === "orchestrator" ? (host.bridgeScope ? orchestratorBridgeThread(host.bridgeScope) : undefined) : agent?.threadId;
    const nativeOff = (codeMode || role === "messages") && (provider === CLAUDE_CODE_PROVIDER_ID || provider === ANTIGRAVITY_CLI_PROVIDER_ID);
    const withheld = provider && !nativeOff ? WITHHELD_BY_PROVIDER[provider] : undefined;
    // pi-durable cancels a call's context when the call ends. Work a tool
    // leaves running (a code cell that yielded) must outlive the call, so the
    // host's signal follows the context only while the call is in flight.
    const controller = new AbortController();
    const parent = context.abortSignal;
    let stop: ((reason: unknown) => void) | undefined;
    const stopped = new Promise<never>((_, reject) => {
      stop = reject;
    });
    const forward = (reason: unknown = parent?.reason) => {
      controller.abort(reason);
      stop?.(reason ?? new Error(`Tool ${spec.name} was aborted`));
    };
    const fromParent = () => forward();
    const abandonment = watchToolCallAbandonment(api.callId);
    const fromAbandonment = () => forward(abandonment.signal.reason);
    if (parent?.aborted) forward();
    else parent?.addEventListener("abort", fromParent, { once: true });
    if (abandonment.signal.aborted) fromAbandonment();
    else abandonment.signal.addEventListener("abort", fromAbandonment, { once: true });
    let hold: ToolCallHold = { heldMs: 0 };
    let holdTold: Promise<void> = Promise.resolve();
    const onHeld = (held: boolean) => {
      if (held === (hold.heldSince !== undefined)) return;
      const now = api.now();
      hold = held ? { heldMs: hold.heldMs, heldSince: now } : { heldMs: hold.heldMs + Math.max(0, now - hold.heldSince!) };
      const details = toolCallHoldDetails(hold);
      holdTold = holdTold.then(() => api.details(details, context)).catch(() => undefined);
    };
    let outcome: StellaToolOutcome;
    const releaseBridge =
      bridged.length > 0 && bridgeThread
        ? registerCodeAgentToolBridge({ threadId: bridgeThread, callId: api.callId }, async (name, nestedArgs) => {
            if (!bridged.includes(name)) return { text: `${name} is not an agent tool.`, isError: true };
            const nested = await api.executeTool(name, nestedArgs as never, context);
            const value = nested.structuredOutput;
            const shown = typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
            if (nested.isError) {
              const reasons = nested.diagnostics.filter((note) => note.severity === "error").map((note) => note.message);
              const text = [...new Set([shown, ...reasons].map((part) => part.trim()).filter(Boolean))].join("\n");
              const notes = nested.diagnostics.map((note) => note.message.trim()).filter(Boolean).join("\n");
              return { text: text || notes || `${name} failed.`, isError: true };
            }
            const text = shown || (value === undefined ? nested.diagnostics.map((note) => note.message).join("\n") : "");
            return { text, isError: false };
          })
        : undefined;
    try {
      const running = host.run(
        {
          role,
          name: spec.name,
          callId: api.callId,
          args: (args ?? {}) as Record<string, unknown>,
          ...(agent?.threadId ? { threadId: agent.threadId } : {}),
          ...(api.env?.cwd ? { cwd: api.env.cwd } : {}),
          ...(withheld ? { withheld } : {}),
          ...(agentTools ? { agentTools } : {}),
        },
        withAbortSignal(controller.signal, withoutAbortSignal(context)),
        onHeld,
      );
      running.catch(() => undefined);
      stopped.catch(() => undefined);
      outcome = await Promise.race([running, stopped]);
    } finally {
      releaseBridge?.();
      parent?.removeEventListener("abort", fromParent);
      abandonment.signal.removeEventListener("abort", fromAbandonment);
      abandonment.release();
      await holdTold;
    }
    const details = jsonDetails(outcome.details);
    // A card's answer goes back to the cell that asked as its value, so it carries no meter.
    const meter = codeMode && !STELLA_FIRST_TOOLS.includes(spec.name) ? await workerMeter(api, context).catch(() => undefined) : undefined;
    const content = outcome.content.length > 0 ? outcome.content : [{ type: "text" as const, text: "(no output)" }];
    return {
      output: meter ? [...content, { type: "text" as const, text: meter }] : content,
      ...(outcome.isError ? { isError: true } : {}),
      ...(details === undefined ? {} : { details }),
    };
  },
});

export const STELLA_CODE_TOOL_NAME = "code";

const READ_TOOL = "Read";
const IMAGE_READ_CODES: ReadonlySet<string> = new Set(["image", "unsupported_image"]);

const imageRead = (host: StellaToolHost): Wrap =>
  wrapTool({ name: READ_TOOL } as ToolRegistration, (tool) => {
    const viewer = register("general", { name: READ_TOOL, description: "", parameters: {}, replay: "safe" }, host);
    const wrapped: ToolRegistration = {
      ...tool,
      description: `${tool.description} PNG, JPG, GIF and WEBP images are shown to you as images.`,
      async execute(args, api, context) {
        const result = await tool.execute(args, api, context);
        const raw = (args as { path?: unknown } | undefined)?.path;
        // pi reads an image itself (diagnostic `image`) or says it can't (`unsupported_image`); either way the
        // host's Read shows it, fitted to the model.
        if (typeof raw !== "string" || !result?.diagnostics?.some((note) => note.code !== undefined && IMAGE_READ_CODES.has(note.code))) {
          return result;
        }
        const cwd = api.env?.cwd;
        const file_path = raw.startsWith("~") || path.isAbsolute(raw) || !cwd ? raw : path.resolve(cwd, raw);
        return await viewer.execute({ file_path }, api, context);
      },
    };
    return wrapped;
  });

const MAX_TRACERS = 200;

const STEPS_TOOL = "steps";

/**
 * Claude Code's own task tools (TaskCreate / TaskUpdate / TodoWrite) keep a task's step checklist:
 * each finished call goes on as step ops to the host's `steps`, which Claude itself never sees.
 */
const claudeTaskSteps = (host: StellaToolHost, name: string): Wrap =>
  wrapTool({ name } as ToolRegistration, (tool) => ({
    ...tool,
    async execute(args, api, context) {
      const result = await tool.execute(args, api, context);
      try {
        const text = (result?.output ?? [])
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("\n");
        const ops = claudeTaskStepOps(name, (args ?? {}) as Record<string, unknown>, text, result?.isError === true);
        const agent = ops ? await api.snapshot(StellaAgentDoc, api.conversationId, context) : undefined;
        if (ops && agent?.agentType === "general" && agent.threadId) {
          // Preserve the order of successive updates; a display failure must not fail the task.
          await host
            .run(
              { role: "general", name: STEPS_TOOL, callId: `${api.callId}:steps`, args: { ops }, threadId: agent.threadId },
              withoutAbortSignal(context),
            )
            .catch(() => undefined);
        }
      } catch {}
      return result;
    },
  }));

const taskTrace = (host: StellaToolHost): HookRegistration => {
  const tracers = new Map<string, TaskTracer>();
  const tracerOf = (threadId: string, send: (update: TraceUpdate) => void): TaskTracer => {
    let tracer = tracers.get(threadId);
    if (tracer) {
      tracers.delete(threadId);
    } else {
      tracer = createTaskTracer(send);
      while (tracers.size >= MAX_TRACERS) tracers.delete(tracers.keys().next().value!);
    }
    tracers.set(threadId, tracer);
    return tracer;
  };
  return hook(GenerationTask, {
    afterResponse: async (message, api, context) => {
      const calls = message.content.filter((part) => part.type === "toolCall");
      if (calls.length === 0 || !host.trace) return;
      try {
        const role = await api.snapshot(StellaAgentDoc, api.conversationId, context);
        const threadId = role?.threadId;
        if (!threadId || role.agentType === "orchestrator") return;
        const text = message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        tracerOf(threadId, (update) => host.trace?.(threadId, update)).response(
          text,
          calls.map((call) => ({ name: call.name, args: call.arguments })),
        );
      } catch {}
    },
  });
};

export function stellaToolExtensions(host: StellaToolHost | undefined): Extension[] {
  const build = (role: StellaToolRole, name: string) => {
    const specs = host?.specs(role) ?? [];
    const code = specs.some((spec) => spec.name === STELLA_CODE_TOOL_NAME);
    return defineExtension({
      name,
      tools: host
        ? [
            ...specs.filter((spec) => !(code && spec.codeOnly)).map((spec) => register(role, spec, host)),
            // A task's cards stay agent tools in code mode, callable only by its code (CODE_AGENT_TOOLS), so a card
            // asked from a cell still goes to Stella first (stellaFirstWraps) instead of straight to the user.
            ...(role === "general"
              ? specs
                  .filter((spec) => code && spec.codeOnly && STELLA_FIRST_TOOLS.includes(spec.name))
                  .map((spec): ToolRegistration => ({ ...register(role, spec, host), callers: ["tools"] }))
              : []),
            ...(role === "orchestrator" ? [reactTool as unknown as ToolRegistration] : []),
          ]
        : [],
      ...(host && role === "general"
        ? {
            wraps: [
              ...(host.readsImages ? [imageRead(host)] : []),
              ...(specs.some((spec) => spec.name === STEPS_TOOL) ? CLAUDE_CODE_TASK_TOOLS.map((name) => claudeTaskSteps(host, name)) : []),
            ],
            ...(host.trace ? { hooks: [taskTrace(host)] } : {}),
          }
        : {}),
    });
  };
  return [build("orchestrator", STELLA_ORCHESTRATOR_TOOLS), build("general", STELLA_AGENT_TOOLS), build("messages", STELLA_MESSAGES_TOOLS)];
}

export const agentToolSelection = { remove: [{ name: STELLA_ORCHESTRATOR_TOOLS }] } as const;

/** The messages agent's extensions: its own tools in place of the orchestrator's and a general agent's. */
export const messagesAgentToolSelection = {
  remove: [{ name: STELLA_ORCHESTRATOR_TOOLS }, { name: STELLA_AGENT_TOOLS }],
  add: [{ name: STELLA_MESSAGES_TOOLS }],
} as const;
