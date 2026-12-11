import { memo, useEffect, useState, type ReactNode } from "react";
import { plainLine, settleFinishedSteps, stepOutcomeShown, taskFinished, type ActivitySnapshot, type TaskStep } from "@stella/contracts/backend/activity";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { deriveRunningActivityIndicatorEntries, type TaskItem } from "@/features/chat/lib/event-transforms";
import type { ActivityIndicatorEntry } from "@stella/contracts/activity-indicator";
import { Icon, Icons, type IconData } from "../../kit";
import { useTokens } from "../../theme";
import { stripLook, useActivityScale, useActivityText } from "./activity-rows";
import { ROW_GLYPHS, STATUS_GLYPHS } from "./status-glyphs";

// The parts the Activity menu draws a task with (its step checklist, the Open line, the row's
// unfold control), and what Activity knows of the conversation's tasks: their checklists
// (`activity.get`) and the running tasks the activity pill counts.

const EMPTY_STEPS_RECORD: Readonly<Record<string, readonly TaskStep[]>> = {};
const EMPTY_WORKING_ENTRIES: readonly ActivityIndicatorEntry[] = [];
const MAX_TIMEOUT_MS = 2_147_483_647;

const sameTaskSteps = (a: readonly TaskStep[] | undefined, b: readonly TaskStep[] | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const sa = a[i]!;
    const sb = b[i]!;
    if (sa === sb) continue;
    if (sa.key !== sb.key || sa.subject !== sb.subject || sa.activeForm !== sb.activeForm || sa.status !== sb.status || sa.outcome !== sb.outcome) {
      return false;
    }
  }
  return true;
};

const sameWorkingEntries = (a: readonly ActivityIndicatorEntry[], b: readonly ActivityIndicatorEntry[]): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.title !== b[i]!.title) return false;
  }
  return true;
};
export type ActivityModel = {
  /** Step checklists per task id; a finished task's never spins on a step it left marked running. */
  steps: Readonly<Record<string, readonly TaskStep[]>>;
  /** The running tasks, as the activity pill counts and names them. */
  workingEntries: readonly ActivityIndicatorEntry[];
};

type CachedModel = { snapshot: ActivitySnapshot | undefined; tasks: readonly TaskItem[]; model: ActivityModel };

// Shared by every `useActivity` caller (top bar pill, Stella bubble, open popover, looks) so one
// commit builds the model once, and unchanged checklists and entries keep their identity.
const modelCache = new Map<string, CachedModel>();
const MAX_CACHED_CONVERSATIONS = 6;

const computeActivity = (snapshot: ActivitySnapshot | undefined, tasks: readonly TaskItem[], conversationId: string | null | undefined): ActivityModel => {
  const cacheKey = conversationId ?? "__none__";
  const prev = modelCache.get(cacheKey);
  if (prev && prev.snapshot === snapshot && prev.tasks === tasks) return prev.model;

  const finished = new Set<string>();
  for (const [id, task] of Object.entries(snapshot?.tasks ?? {})) if (taskFinished(task)) finished.add(id);
  // A finish heard from either side stands: a device that missed the end still holds the task as running.
  for (let i = 0; i < tasks.length; i += 1) {
    const task = tasks[i]!;
    if (task.status !== "running") finished.add(task.id);
  }

  const prevSteps = prev?.model.steps ?? EMPTY_STEPS_RECORD;
  let stepsChanged = false;
  const nextSteps: Record<string, readonly TaskStep[]> = {};
  let count = 0;
  for (const [id, entry] of Object.entries(snapshot?.steps ?? {})) {
    if (entry.steps.length === 0) continue;
    count += 1;
    const settled = finished.has(id) ? settleFinishedSteps(entry.steps) : entry.steps;
    const before = prevSteps[id];
    if (before && sameTaskSteps(before, settled)) nextSteps[id] = before;
    else {
      nextSteps[id] = settled;
      stepsChanged = true;
    }
  }
  const steps = !stepsChanged && count === Object.keys(prevSteps).length ? prevSteps : count === 0 ? EMPTY_STEPS_RECORD : nextSteps;

  const rawEntries = deriveRunningActivityIndicatorEntries(tasks);
  const workingEntries =
    prev && sameWorkingEntries(prev.model.workingEntries, rawEntries) ? prev.model.workingEntries : rawEntries.length === 0 ? EMPTY_WORKING_ENTRIES : rawEntries;

  const model = prev && prev.model.steps === steps && prev.model.workingEntries === workingEntries ? prev.model : { steps, workingEntries };
  modelCache.delete(cacheKey);
  modelCache.set(cacheKey, { snapshot, tasks, model });
  while (modelCache.size > MAX_CACHED_CONVERSATIONS) {
    const oldest = modelCache.keys().next().value;
    if (typeof oldest !== "string") break;
    modelCache.delete(oldest);
  }
  return model;
};

/** The conversation's running tasks and their step checklists (`activity.get`), overlaid with this device's own view of its tasks. */
export function useActivity(conversationId: string | null | undefined, tasks: readonly TaskItem[]): ActivityModel {
  const view = useBackendView("activity.get", conversationId ? { conversationId } : "skip", { keepPreviousValue: true });
  return computeActivity(view.value, tasks, conversationId);
}
/**
 * Sleeps until wall-clock `deadlineMs` (`Date.now() >= deadlineMs`), rearming if a long delay was
 * clamped to `MAX_TIMEOUT_MS` or if a backward clock jump woke the timer early, and revalidating
 * immediately on window focus or visibility resume.
 */
export const scheduleWallDeadline = (deadlineMs: number, onDue: () => void): (() => void) => {
  let disposed = false;
  let timerId: number | null = null;

  const clear = () => {
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
  };

  const arm = () => {
    if (disposed) return;
    clear();
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      onDue();
      return;
    }
    const delayMs = Math.min(MAX_TIMEOUT_MS, remaining);
    timerId = window.setTimeout(() => {
      timerId = null;
      arm();
    }, delayMs);
  };

  const handleResume = () => {
    if (disposed || document.visibilityState === "hidden") return;
    arm();
  };

  window.addEventListener("focus", handleResume);
  document.addEventListener("visibilitychange", handleResume);
  arm();

  return () => {
    disposed = true;
    clear();
    window.removeEventListener("focus", handleResume);
    document.removeEventListener("visibilitychange", handleResume);
  };
};

const STEP_ICON: Record<TaskStep["status"], IconData> = {
  done: STATUS_GLYPHS.done,
  in_progress: STATUS_GLYPHS.working,
  pending: STATUS_GLYPHS.pending,
  skipped: STATUS_GLYPHS.skipped,
};

const REVEAL_S = 0.24;

/**
 * Content that slides open and shut under its row: its height rides `layout` from 0 to its own,
 * and it stays mounted once opened so closing animates too.
 */
export const Reveal = memo(function Reveal({ open, children }: { open: boolean; children?: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  return (
    <col w="full" minW={0} h={open ? undefined : 0} clip={0} layout={REVEAL_S} inert={!open}>
      {mounted || open ? (
        <col w="full" minW={0} opacity={open ? 1 : 0} motion={{ dur: open ? REVEAL_S : REVEAL_S * 0.6 }} enter={{ opacity: 0, dur: REVEAL_S }}>
          {children}
        </col>
      ) : null}
    </col>
  );
});
/** A task's step checklist: what's done, what runs now, what's left. An outcome shows only when it adds to its step. */
export const StepChecklist = memo(function StepChecklist({ steps }: { steps: readonly TaskStep[] }) {
  const t = useTokens();
  const s = useActivityScale();
  const text = useActivityText();
  const rowText = text.step;
  return (
    <col role="list" label="Steps" gap={s.stepGap} minW={0}>
      {steps.map((step) => {
        const running = step.status === "in_progress";
        const quiet = step.status === "pending" || step.status === "skipped";
        const outcome = step.status === "done" ? stepOutcomeShown(step) : undefined;
        return (
          <row key={step.key} gap={s.stepGapX} align="start" minW={0}>
            <box w={s.stepIconBox} h={Math.round(s.step * 1.35)} center shrink={false} inert>
              <Icon
                icon={STEP_ICON[step.status]}
                size={running ? s.stepIcon + 1 : step.status === "done" ? s.stepIcon + 0.5 : s.stepIcon}
                color={running ? t.c.interactive : t.c.textWeak}
                opacity={quiet ? 0.38 : step.status === "done" ? 0.78 : undefined}
                spin={running ? 1.4 : undefined}
              />
            </box>
            <col grow={1} minW={0} gap={1}>
              <text {...rowText} weight={running ? 500 : 400} color={running ? t.c.textStrong : quiet ? t.c.textWeak : t.c.textBase} maxLines={2} truncate>
                {plainLine(running && step.activeForm ? step.activeForm : step.subject)}
              </text>
              {outcome ? (
                <text {...text.meta} color={t.c.textWeak} maxLines={2} truncate>
                  {outcome}
                </text>
              ) : null}
            </col>
          </row>
        );
      })}
    </col>
  );
});

/** The Open line under an unfolded row: where its work and report are, in focus. */
export const OpenAction = memo(function OpenAction({ label, onPress }: { label: string; onPress: () => void }) {
  const t = useTokens();
  const l = stripLook(t);
  const s = useActivityScale();
  const text = useActivityText();
  return (
    <row role="button" focusable label={label} align="center" gap={5} selfAlign="start" py={3} pl={5} pr={8} ml={-5} radius={s.radius - 2} hoverFill={l.hover} motion={{ dur: 0.12 }} hoverGroup onPress={onPress}>
      <Icon icon={ROW_GLYPHS.open} size={s.chevronIcon} color={t.c.textMuted} hoverColor={t.c.textStrong} />
      <text {...text.meta} weight={500} color={t.c.textWeak} hoverColor={t.c.textStrong} nowrap>
        {label}
      </text>
    </row>
  );
});

/** One of a row's square controls at its end. */
const RowControl = memo(function RowControl({
  label,
  icon,
  iconSize,
  opacity,
  expanded,
  rotate,
  onPress,
  onFocus,
}: {
  label: string;
  icon: IconData;
  iconSize: number;
  opacity: number;
  expanded?: boolean;
  rotate?: number;
  onPress: () => void;
  onFocus?: (focused: boolean, visible: boolean) => void;
}) {
  const t = useTokens();
  const l = stripLook(t);
  const s = useActivityScale();
  const glyph = <Icon icon={icon} size={iconSize} strokeWidth={1.5} color={t.c.textMuted} hoverColor={t.c.textStrong} />;
  return (
    <box
      role="button"
      focusable
      label={label}
      expanded={expanded}
      w={s.chevron}
      h={s.chevron}
      shrink={false}
      radius={s.radius - 1}
      center
      opacity={opacity}
      hoverFill={l.hover}
      hoverGroup
      motion={{ dur: 0.12 }}
      onFocus={onFocus}
      onPress={onPress}
    >
      {rotate === undefined ? glyph : <box rotate={rotate} motion={{ dur: REVEAL_S }}>{glyph}</box>}
    </box>
  );
});

/**
 * A row's controls at its end, centred on its title's line, each in a slot of its own that the row
 * always keeps: the unfold chevron. Nothing moves on hover: `room` is the padding the row keeps for
 * the slot, so its title truncates at the same place either way, and the slot sits inside the
 * row's highlight.
 */
export function useRowControls({
  title,
  lit,
  expandable,
  expanded,
  onToggle,
  onFocus,
  top,
}: {
  title: string;
  lit: boolean;
  expandable: boolean;
  expanded: boolean;
  onToggle: () => void;
  onFocus?: (focused: boolean, visible: boolean) => void;
  top: number;
}): { node: ReactNode; room: number } {
  const s = useActivityScale();
  if (!expandable) return { node: null, room: s.rowPx + 2 };
  return {
    room: s.chevron + 8,
    node: (
      <row absolute={{ right: 4, top }} align="center">
        <RowControl
          label={`${title} — ${expanded ? "collapse" : "expand"}`}
          icon={Icons.stella.ChevronDown}
          iconSize={s.chevronIcon}
          opacity={lit || expanded ? 0.95 : 0.45}
          expanded={expanded}
          rotate={expanded ? Math.PI : 0}
          onPress={onToggle}
          onFocus={onFocus}
        />
      </row>
    ),
  };
}
