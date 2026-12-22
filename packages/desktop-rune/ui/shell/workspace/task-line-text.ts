import { plainLine, type TaskTrace } from "@stella/contracts/backend/activity";
import type { TaskItem } from "@/features/chat/lib/event-transforms";
import { taskLineParts, type TaskLineParts } from "@stella/contracts/task-line";
import { translateNow } from "@/shared/i18n";

const partsText = (parts: TaskLineParts): string =>
  translateNow(`taskLine.${parts.key}`, {
    ...parts.params,
    ...(parts.inner ? { inner: partsText(parts.inner) } : {}),
  });

export const taskLineText = (line: string): string => {
  const parts = taskLineParts(line);
  return parts ? partsText(parts) : line;
};

// A trace is batched separately from the agent's visible updates. Don't let a late trace
// put an old action above a newer message, either in the peek or the manual activity list.
export function currentTaskLine(task: TaskItem | undefined, trace: TaskTrace | undefined, updates: readonly string[]) {
  const latest = updates.at(-1);
  const traced = trace?.line && taskLineText(plainLine(trace.line));
  if (latest && (!traced || (task?.assistantMessagesUpdatedAtMs ?? 0) > (trace?.lineAt ?? 0))) {
    return plainLine(latest) || traced;
  }
  return traced;
}
