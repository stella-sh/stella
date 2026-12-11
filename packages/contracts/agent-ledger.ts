import type { TaskLifecycleStatus } from "./agent-runtime.js";
import type { AgentPause } from "./agent-pause.js";
import {
  agentStatusOf,
  type AgentStatus,
} from "./agent-status.js";
import type { AgentThreadSummary } from "./backend/agent-threads.js";

type LedgerAgent = {
  agentId: string;
  title: string;
  status: AgentStatus;
  agentType: string;
  parentAgentId?: string;
  placement?: string;
  runsOnDeviceId?: string;
  attemptGeneration: number;
  createdAtMs: number;
  updatedAtMs: number;
  errorMessage?: string;
};

export const LEDGER_LOOKUP_LIMIT = 24;

export const ledgerAgentFromThread = (
  thread: AgentThreadSummary,
): LedgerAgent => ({
  agentId: thread.threadId,
  title: thread.description.trim(),
  status: agentStatusOf(thread.status) ?? "failed",
  agentType: thread.agentType || "general",
  ...(thread.parentThreadId ? { parentAgentId: thread.parentThreadId } : {}),
  placement: thread.placement,
  ...((thread.runsOnDeviceId ?? thread.executorDeviceId)
    ? { runsOnDeviceId: thread.runsOnDeviceId ?? thread.executorDeviceId }
    : {}),
  attemptGeneration: thread.attemptGeneration,
  createdAtMs: thread.createdAt,
  updatedAtMs: thread.updatedAt,
  ...(thread.errorMessage?.trim()
    ? { errorMessage: thread.errorMessage.trim() }
    : {}),
});

export const isTopLevelAgent = (agent: { parentAgentId?: string }): boolean =>
  !agent.parentAgentId;

export type TopLevelAgentActivity<T> = {
  task: T;
  status: TaskLifecycleStatus;
  working: boolean;
  paused?: AgentPause;
  helpers: readonly T[];
};

type ActivityAgent = {
  id: string;
  parentAgentId?: string;
  status: TaskLifecycleStatus;
  waitingFor?: string;
  waitingForHelpers?: boolean;
  paused?: AgentPause;
};

export const isAgentWorking = (agent: ActivityAgent): boolean =>
  agent.status === "running" && !agent.waitingFor && !agent.waitingForHelpers && !agent.paused;

export const topLevelAgentActivity = <T extends ActivityAgent>(
  tasks: readonly T[],
): TopLevelAgentActivity<T>[] => {
  const ids = new Set(tasks.map((task) => task.id));
  const childrenByParent = new Map<string, T[]>();
  for (const task of tasks) {
    const parentId = task.parentAgentId;
    if (!parentId || parentId === task.id || !ids.has(parentId)) continue;
    const children = childrenByParent.get(parentId);
    if (children) children.push(task);
    else childrenByParent.set(parentId, [task]);
  }
  return tasks.filter(isTopLevelAgent).map((task) => {
    const helpers: T[] = [];
    const seen = new Set([task.id]);
    const pending = [...(childrenByParent.get(task.id) ?? [])];
    for (let next = pending.pop(); next; next = pending.pop()) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      helpers.push(next);
      pending.push(...(childrenByParent.get(next.id) ?? []));
    }
    const helperWorking = helpers.some(isAgentWorking);
    const helperPause = helpers.find((helper) => helper.status === "running" && helper.paused)?.paused;
    const status: TaskLifecycleStatus =
      task.status === "completed" && (helperWorking || helperPause) ? "running" : task.status;
    const working = isAgentWorking(task) || helperWorking;
    const paused =
      status === "running" && !working ? (task.paused ?? (task.waitingFor ? undefined : helperPause)) : undefined;
    return { task, status, working, ...(paused ? { paused } : {}), helpers };
  });
};

export const agentTaskStatus = (status: AgentStatus): TaskLifecycleStatus => {
  switch (status) {
    case "completed":
    case "canceled":
      return status;
    case "failed":
      return "error";
    default:
      return "running";
  }
};

export const ledgerThreadTaskStatus = (status: string): TaskLifecycleStatus =>
  agentTaskStatus(agentStatusOf(status) ?? "failed");
