import type { CloudExecutionSelection } from "@stella/contracts/agent-engine";
import { MAX_AGENT_DEPTH } from "@stella/contracts/agent-depth";
import { buildThreadListing, STELLA_MESSAGE_TARGET } from "@stella/contracts/agent-directory";
import type { AgentLogCalls } from "@stella/contracts/backend/agent-logs";
import { AGENT_PROMPT_MAX_CHARS, agentStopText } from "@stella/contracts/backend/agent-threads";
import { findDeviceDestination, type DevicesResponse } from "@stella/contracts/turn-plane/placement";
import {
  AGENT_WORKSPACE_CHOICES,
  agentWorkspaceSize,
  type AgentWorkspaceChoice,
} from "@stella/contracts/turn-plane/turn-start";
import type { CloudAgentHelperTool } from "@stella/executor-cloud/cloud-agent-helpers-protocol";
import { readAgentDirectory, stopAgentThread, type AgentMessagingCaller } from "../agent-messaging.js";
import {
  CLOUD_AGENT_DEPTH_LIMIT_ERROR,
  CloudAgentDispatchRefused,
  dispatchCloudAgentTurn,
  toolScopedId,
  type CloudAgentControlReceipt,
  type CloudAgentDispatchDependencies,
} from "../cloud-agent-dispatch.js";
import { resolveCloudSpawnExecution } from "../cloud-spawn-model.js";
import { spawnDeviceAgent } from "../device-agent-tools.js";

export type TaskHelperToolRequest = {
  ownerId: string;
  ownerGeneration: string;
  conversationId: string;
  task: {
    threadId: string;
    turnId: string;
    attemptGeneration: number;
    depth: number;
    parentThreadId?: string;
    label: string;
    execution?: CloudExecutionSelection;
  };
  callId: string;
  name: CloudAgentHelperTool;
  args: Record<string, unknown>;
};

export type TaskHelperToolResult = { ok: true; text: string } | { ok: false; error: string };

export type TaskHelperHost = Readonly<{
  storage: DurableObjectStorage;
  owner: AgentMessagingCaller;
  devices: () => Promise<DevicesResponse | undefined>;
  dispatch: CloudAgentDispatchDependencies;
  rememberReceipt: (receipt: CloudAgentControlReceipt) => Promise<unknown>;
  sessionHistory: (conversationId: string, query: Record<string, unknown>) => Promise<unknown>;
}>;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const deviceModelOf = (execution: CloudExecutionSelection | undefined): string | undefined =>
  execution?.engine === "anthropic"
    ? execution.model && execution.model !== "default"
      ? `claude-code/${execution.model}`
      : "claude-code"
    : undefined;

const spawn = async (host: TaskHelperHost, input: TaskHelperToolRequest): Promise<TaskHelperToolResult> => {
  const { task, args } = input;
  const description = text(args.description);
  const prompt = text(args.prompt);
  const model = text(args.model) || undefined;
  const destination = text(args.destination);
  const workspaceArg = text(args.workspace);
  if (!description) return { ok: false, error: "description is required: the agent's name, the work it is given." };
  if (!prompt) return { ok: false, error: "prompt is required: the agent's brief." };
  if (prompt.length > AGENT_PROMPT_MAX_CHARS) {
    return { ok: false, error: `The brief can be at most ${AGENT_PROMPT_MAX_CHARS} characters; put the rest in a file it can read.` };
  }
  if (workspaceArg && !(AGENT_WORKSPACE_CHOICES as readonly string[]).includes(workspaceArg)) {
    return { ok: false, error: `workspace must be one of ${AGENT_WORKSPACE_CHOICES.map((choice) => `"${choice}"`).join(", ")}, or omitted.` };
  }
  if (task.depth + 1 > MAX_AGENT_DEPTH) return { ok: false, error: CLOUD_AGENT_DEPTH_LIMIT_ERROR };
  const workspace = workspaceArg ? agentWorkspaceSize(workspaceArg as AgentWorkspaceChoice) : undefined;
  const scoped = (purpose: "thread" | "turn" | "message") =>
    toolScopedId({
      ownerGeneration: input.ownerGeneration,
      parentTurnId: `task:${task.threadId}`,
      purpose,
      toolCallId: `${task.turnId}:${task.attemptGeneration}:${input.callId}`,
    });

  if (destination && destination.toLowerCase() !== "cloud") {
    if (workspace) return { ok: false, error: "workspace is for agents in the cloud only; leave it out to start one on a computer." };
    const listed = await host.devices();
    if (!listed) return { ok: false, error: "Couldn't read the connected devices list right now, so nothing started. Try again in a moment." };
    const device = findDeviceDestination(listed.devices, destination);
    if (!device) {
      return {
        ok: false,
        error: `No connected device has the device_id or name ${destination}, so nothing started. Use a device_id from the connected devices list, or "cloud".`,
      };
    }
    const name = device.label?.trim() || device.deviceId;
    if (!device.online) {
      return {
        ok: false,
        error: `${name} is offline, so the agent can't start there now and nothing is queued. Start it in the cloud, or tell your starter it has to wait until ${name} is back on.`,
      };
    }
    const runsOn = model ?? deviceModelOf(task.execution);
    if (runsOn && /^claude-code(?:[/:]|$)/u.test(runsOn) && device.availability && !device.availability.capabilities.includes("claude-code")) {
      return {
        ok: false,
        error: `${name} isn't signed in to Claude Code, so a Claude Code agent can't run there. Ask your starter to have the user sign in to Claude on ${name} (Settings › AI plans there), or start the agent in the cloud.`,
      };
    }
    const started = await spawnDeviceAgent(
      {
        ...host.owner,
        conversationId: input.conversationId,
        parentTurnId: task.turnId,
        parentThreadId: task.threadId,
      },
      {
        clientMsgId: await scoped("message"),
        targetDeviceId: device.deviceId,
        description,
        prompt,
        ...(runsOn ? { model: runsOn } : {}),
      },
    );
    return {
      ok: true,
      text: [
        `Started ${started.threadId} (${name} [device ${device.deviceId}]). Its report comes to you as a new message after your turn ends.`,
        started.waitingForDevice
          ? `${name} can't take it yet (not ready, or waiting for the user to allow work from other devices there), so it starts once it can (it waits for that, up to a week). Tell your starter.`
          : "",
      ]
        .filter(Boolean)
        .join("\n"),
    };
  }

  if (!task.execution) return { ok: false, error: "This task's own model isn't known here, so pass model to start an agent." };
  const execution = resolveCloudSpawnExecution(model, task.execution);
  const spawnThreadKey = `taskSpawnThread:${task.threadId}:${task.turnId}:${task.attemptGeneration}:${input.callId}`;
  const stored = await host.storage.get<string>(spawnThreadKey);
  const threadId = stored ?? (await scoped("thread"));
  const turnId = await scoped("turn");
  const receipt = await dispatchCloudAgentTurn({
    dependencies: host.dispatch,
    caller: {
      ownerId: input.ownerId,
      ownerGeneration: input.ownerGeneration,
      conversationId: input.conversationId,
      parentTurnId: task.turnId,
      parentThreadId: task.threadId,
      parentLabel: task.label,
      agentDepth: task.depth,
    },
    attempt: {
      threadId,
      attemptGeneration: 1,
      turnId,
      clientMsgId: turnId,
      description,
      prompt,
      execution,
      ...(workspace ? { workspace } : {}),
      ...(stored
        ? {}
        : {
            allowSpareThreadId: true,
            onThreadIdSelected: async (selected: string) => {
              await host.storage.put(spawnThreadKey, selected);
            },
          }),
    },
  });
  await host.rememberReceipt(receipt).catch(() => undefined);
  return {
    ok: true,
    text: `Started ${receipt.threadId} (cloud, on a machine of its own). Its report comes to you as a new message after your turn ends.`,
  };
};

const threadHistory = async (host: TaskHelperHost, input: TaskHelperToolRequest): Promise<TaskHelperToolResult> => {
  const { thread, ...query } = input.args;
  const caller = {
    conversationId: input.conversationId,
    threadId: input.task.threadId,
    ...(input.task.parentThreadId ? { parentThreadId: input.task.parentThreadId } : {}),
  };
  if (query.op === "threads") {
    const directory = await readAgentDirectory(host.owner, input.conversationId);
    return { ok: true, text: JSON.stringify(buildThreadListing({ caller, agents: directory.agents, sessions: directory.sessions })) };
  }
  const wanted = text(thread);
  if (!wanted) return { ok: false, error: "thread is required: the thread_id to read." };
  if (wanted === input.conversationId || wanted.toLowerCase() === STELLA_MESSAGE_TARGET) {
    return { ok: true, text: JSON.stringify(await host.sessionHistory(input.conversationId, query)) };
  }
  const [directory, logged] = await Promise.all([
    readAgentDirectory(host.owner, input.conversationId, [wanted]),
    (host.owner.ownerInternal("agentLogs.cloudHistory", { threadId: wanted, query }) as Promise<AgentLogCalls["agentLogs.history"]["result"]>).then(
      (answer) => ({ answer }),
      (error: unknown) => ({ error }),
    ),
  ]);
  if (directory.sessions.some((row) => row.conversationId === wanted)) {
    return { ok: true, text: JSON.stringify(await host.sessionHistory(wanted, query)) };
  }
  const row = directory.agents.find((agent) => agent.threadId === wanted);
  if (!row) {
    return { ok: false, error: `No thread ${wanted} you can reach. history.threads() lists them; an older one's thread_id is in your own history.` };
  }
  if ("error" in logged) throw logged.error;
  const answer = logged.answer;
  const result = answer.result;
  if (query.op !== "read" || !result || typeof result !== "object" || Array.isArray(result)) {
    return { ok: true, text: JSON.stringify(result) };
  }
  const synced = answer.syncedAt !== undefined ? ` at ${new Date(answer.syncedAt).toISOString()}` : "";
  return {
    ok: true,
    text: JSON.stringify({
      ...(result as Record<string, unknown>),
      status: row.waitingFor !== undefined ? "waiting" : row.status,
      copy: row.offline
        ? `${row.where} is offline, so this is the thread as it last synced${synced}.`
        : `Synced from ${row.where}${synced}; it syncs as the thread works.`,
    }),
  };
};

const stop = async (host: TaskHelperHost, input: TaskHelperToolRequest): Promise<TaskHelperToolResult> => {
  const threadId = text(input.args.thread_id);
  if (!threadId) return { ok: false, error: "thread_id is required: the agent to stop." };
  if (threadId === input.task.threadId) return { ok: false, error: "That thread_id is you. To stop, end your turn." };
  const controlRequestId = `task-stop:${(
    await toolScopedId({
      ownerGeneration: input.ownerGeneration,
      parentTurnId: `task:${input.task.threadId}`,
      purpose: "message",
      toolCallId: `stop:${input.task.turnId}:${input.task.attemptGeneration}:${input.callId}`,
    })
  ).replaceAll("-", "")}`;
  const stopped = await stopAgentThread(host.owner, {
    conversationId: input.conversationId,
    threadId,
    controlRequestId,
    requesterThreadId: input.task.threadId,
  });
  return { ok: true, text: agentStopText(stopped) };
};

export const runTaskHelperTool = async (
  host: TaskHelperHost,
  input: TaskHelperToolRequest,
): Promise<TaskHelperToolResult> => {
  try {
    switch (input.name) {
      case "spawn_agent":
        return await spawn(host, input);
      case "thread_history":
        return await threadHistory(host, input);
      case "stop_agent":
        return await stop(host, input);
    }
  } catch (error) {
    if (error instanceof CloudAgentDispatchRefused) return { ok: false, error: error.message };
    return { ok: false, error: errorMessage(error).slice(0, 2_000) };
  }
};