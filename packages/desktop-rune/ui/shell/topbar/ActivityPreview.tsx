import { StepChecklist } from "../workspace/StepChecklist";
import { plainLine, type TaskTrace, type TaskStep } from "@stella/contracts/backend/activity";
import { getTaskAgentUpdates, type TaskItem } from "@/features/chat/lib/event-transforms";
import { useT } from "@/shared/i18n";
import { useTokens, look, fontSize, radius } from "../../theme";
import { TaskStatusIcon } from "../workspace/activity-rows";
import { currentTaskLine } from "../workspace/task-line-text";

// Only user-facing updates, never reasoning or inferred checklist items. The trace can be a
// shortened copy of the latest message, so don't present both as separate steps.
function progressLines(task: TaskItem, trace?: TaskTrace) {
  const result: string[] = [];
  const add = (text: string) => {
    const line = text.replace(/[.:]$/u, "").trim();
    if (!line || line === task.description.trim() || result.some((other) => other.startsWith(line) || line.startsWith(other))) return;
    result.push(line);
  };
  const updates = getTaskAgentUpdates(task);
  const current = currentTaskLine(task, trace, updates);
  if (current) add(current);
  for (let i = updates.length - 1; i >= 0 && result.length < 3; i--) add(plainLine(updates[i]!));
  if (!result.length && task.statusText && task.statusText.trim() !== task.description.trim()) add(plainLine(task.statusText));
  return result;
}

export function ActivityPreview({
  task,
  steps,
  trace,
  onOpen,
  onHover,
  onFocusWithin,
  onClose,
}: {
  task: TaskItem;
  steps?: readonly TaskStep[];
  trace?: TaskTrace;
  onOpen: () => void;
  onHover: (inside: boolean) => void;
  onFocusWithin: (within: boolean) => void;
  onClose: () => void;
}) {
  const t = useT();
  const tk = useTokens();
  const title = task.description.trim() || t("shell.workspace.activity");
  const planned = !!steps?.length && task.status === "running" && !task.paused && !task.waitingFor;
  const [current, ...previous] = planned ? [] : progressLines(task, trace);
  const status =
    task.status === "completed"
      ? t("app.chat.activityPill.statusDone")
      : task.status === "error"
        ? t("app.chat.activityPill.statusError")
        : task.status === "canceled"
          ? t("app.chat.activityPill.statusCanceled")
          : task.paused || task.waitingFor
            ? t("app.chat.activityPill.statusWaiting")
            : current || t("app.chat.activityPill.statusRunning");
  return (
    <col
      id="activity-pill-preview"
      w="full"
      minW={0}
      px={18}
      py={14}
      gap={5}
      role="button"
      focusable
      cursor="pointer"
      label={t("app.chat.activityPill.openActivity", { label: title })}
      keys={["Escape"]}
      onKey={(event) => {
        if (event.key === "Escape") onClose();
      }}
      onHover={onHover}
      onFocusWithin={onFocusWithin}
      onPress={onOpen}
      layout={0.24}
    >
      <text {...look(fontSize.lg, 600, { lh: 1.35 })} color={tk.c.textStrong} maxLines={2} truncate>
        {title}
      </text>
      {planned ? (
        <StepChecklist steps={steps} compact />
      ) : (
        <>
          <row w="full" align="start" gap={8}>
            <TaskStatusIcon status={task.status} paused={!!task.paused} waiting={!!task.waitingFor} />
            <text {...look(fontSize.md, 500, { lh: 1.42 })} minW={0} grow={1} maxLines={2} truncate color={tk.c.textBase}>
              {status}
            </text>
          </row>
          {previous.map((line) => (
            <row key={line} w="full" align="center" gap={8} enter={{ opacity: 0, y: -3, dur: 0.22 }}>
              <box w={18} center>
                <box w={4} h={4} radius={radius.full} fill={tk.c.textWeak} />
              </box>
              <text {...look(fontSize.base, 400, { lh: 1.4 })} color={tk.c.textWeak} grow={1} minW={0} nowrap truncate>
                {line}
              </text>
            </row>
          ))}
        </>
      )}
    </col>
  );
}
