import { useMemo } from "react";
import { isPlacementThreadId, placementAliases } from "@stella/contracts/placement-thread-id";
import type { TaskNeed } from "@stella/contracts/task-condition";
import { usePendingCloudBrowserInteractions } from "@/features/cloud/use-cloud-browser-interactions";
import { useConversationUserAsks } from "@/features/user-ask/user-ask-store";
import type { TaskItem } from "../lib/event-transforms";

/** The chat's tasks, with the ones stopped on something only the person can do saying what it is. */
export function useTaskNeeds(conversationId: string | null | undefined, tasks: TaskItem[]): TaskItem[] {
  const asks = useConversationUserAsks(conversationId);
  const interactions = usePendingCloudBrowserInteractions();
  return useMemo(() => {
    const needs = new Map<string, TaskNeed>();
    for (const { threadId, interactionId, displayOrigin } of interactions) {
      if (threadId) needs.set(threadId, { kind: "browser-sign-in", origin: displayOrigin, interactionId });
    }
    for (const { threadId, blocking, detail } of asks) {
      // A question with a default answer doesn't hold the task up.
      if (!threadId || !blocking || needs.has(threadId)) continue;
      const text = (detail.kind === "question" ? detail.questions[0]?.question : detail.purpose)?.trim();
      needs.set(threadId, detail.kind === "question" ? { kind: "answer", ...(text ? { question: text } : {}) } : { kind: "details", ...(text ? { purpose: text } : {}) });
    }
    if (needs.size === 0) return tasks;
    const aliases = [...needs.keys()].some(isPlacementThreadId) ? placementAliases(tasks.map((task) => task.id)) : undefined;
    const byTask = new Map([...needs].map(([id, need]) => [aliases?.get(id) ?? id, need]));
    return tasks.map((task) => {
      const need = task.status === "running" ? byTask.get(task.id) : undefined;
      return need ? { ...task, need } : task;
    });
  }, [asks, interactions, tasks]);
}
