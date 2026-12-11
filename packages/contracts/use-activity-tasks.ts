import { useMemo } from "react";
import { taskFinished, type TaskStep } from "@stella/contracts/backend/activity";
import type { ActivityIndicatorEntry } from "@stella/contracts/activity-indicator";
import { runningActivityIndicatorEntries } from "./activity-hub-model";
import { useBackendView } from "./backend";
import { useActivityHubSelector, type ActivityHubData } from "./main-shell-store";
import type { MobileTask } from "../types";

const NO_TASKS: MobileTask[] = [];

const selectConversationId = (hub: ActivityHubData | null) => hub?.conversationId ?? null;
const selectTasks = (hub: ActivityHubData | null) => hub?.tasks ?? NO_TASKS;

export type RunningTask = { task: MobileTask; steps?: readonly TaskStep[] };

export type MobileActivityTasks = {
  conversationId: string | null;
  /** The open conversation's running top-level tasks, newest activity first, each with its checklist. */
  running: readonly RunningTask[];
  /** The same tasks as the status pill counts and names them. */
  entries: readonly ActivityIndicatorEntry[];
};

/**
 * The open conversation's running tasks (this phone's view of them), with the step checklists the
 * account keeps for them (`activity.get`). A task the account already knows has ended doesn't count
 * as running even while this phone hasn't heard of its end yet.
 */
export function useActivityTasks(): MobileActivityTasks {
  const conversationId = useActivityHubSelector(selectConversationId);
  const tasks = useActivityHubSelector(selectTasks);
  const snapshot = useBackendView("activity.get", conversationId ? { conversationId } : "skip").value;
  return useMemo(() => {
    const known = snapshot?.tasks ?? {};
    const checklists = snapshot?.steps ?? {};
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const running: RunningTask[] = [];
    const entries: ActivityIndicatorEntry[] = [];
    for (const entry of runningActivityIndicatorEntries(tasks)) {
      const task = byId.get(entry.id);
      if (!task || taskFinished(known[entry.id])) continue;
      const steps = checklists[entry.id]?.steps;
      running.push(steps?.length ? { task, steps } : { task });
      entries.push(entry);
    }
    return { conversationId, running, entries };
  }, [conversationId, snapshot, tasks]);
}