import { createContext, memo, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { getCompactActivityStatusText, isActivityTaskWorking, type CompactActivitySummary, type TaskItem } from "@/features/chat/lib/event-transforms";
import { selectLatestAgentAssistantMessage } from "@/features/chat/lib/agent-assistant-summary";
import type { TaskLifecycleStatus } from "@stella/contracts/agent-runtime";
import { useT } from "@/shared/i18n";
import { Icon, type IconData } from "../../kit";
import { APP_TRACKING, derive, fontSize, look, mixOklch, useTokens, type Tokens, radius } from "../../theme";
import { TextShimmer } from "../../chat/TextShimmer";
import { STATUS_GLYPHS } from "./status-glyphs";


/**
 * The activity menu's sizes. Desktop's menu (`desktop`) and the phone's (`phone`, the React Native
 * app's activity sheet sizes) each provide theirs around the list; anything else showing these rows
 * (the Files section's helper cells) keeps `compact`, the original desk-sized set.
 */
export type ActivityScale = {
  /** The menu's widest, its gap to the window's sides (both together), its tallest and its share of the window's height. */
  menu: { w: number; margin: number; maxH: number; vh: number };
  /** Text sizes: a row's title, its one line under it, section and fold labels, checklist steps. */
  title: number;
  meta: number;
  label: number;
  step: number;
  /** A row's status glyph and the column it sits in; the unread dot. */
  icon: number;
  iconBox: number;
  dot: number;
  /** A row's padding, the gap between its glyph and its text, its corner radius. */
  rowPy: number;
  rowPx: number;
  rowGap: number;
  radius: number;
  /** The unfold control's square and glyph (a row's other controls take the same square). */
  chevron: number;
  chevronIcon: number;
  /** A checklist step's glyph, its column, the gap to its text and between steps. */
  stepIcon: number;
  stepIconBox: number;
  stepGapX: number;
  stepGap: number;
  /** Space above a section label after the first, and under it. */
  sectionMt: number;
  sectionMb: number;
  /** The list's own padding inside the menu. */
  pad: { top: number; x: number; bottom: number };
  /** Letter-spacing of row and step text: the app's under the shell, none in a popover menu. */
  tracking: number;
};

export const ACTIVITY_SCALE = {
  compact: {
    menu: { w: 352, margin: 32, maxH: 512, vh: 0.6 },
    title: fontSize.base,
    meta: fontSize.xs,
    label: fontSize.xs,
    step: fontSize.sm,
    icon: 14,
    iconBox: 16,
    dot: 6,
    rowPy: 6,
    rowPx: 6,
    rowGap: 10,
    radius: radius.md,
    chevron: 24,
    chevronIcon: 13,
    stepIcon: 12,
    stepIconBox: 14,
    stepGapX: 9,
    stepGap: 5,
    sectionMt: 12,
    sectionMb: 3,
    pad: { top: 12, x: 14, bottom: 14 },
    tracking: APP_TRACKING,
  },
  // 20% wider and 10% taller than `compact`, each size a step up.
  desktop: {
    menu: { w: 424, margin: 32, maxH: 564, vh: 0.66 },
    title: 14,
    meta: 12,
    label: 12,
    step: 13,
    icon: 15,
    iconBox: 18,
    dot: 7,
    rowPy: 7,
    rowPx: 7,
    rowGap: 11,
    radius: radius.md,
    chevron: 28,
    chevronIcon: 14,
    stepIcon: 13,
    stepIconBox: 15,
    stepGapX: 10,
    stepGap: 6,
    sectionMt: 14,
    sectionMb: 4,
    pad: { top: 12, x: 14, bottom: 14 },
    tracking: 0,
  },
  // The phone's menu (mobile-rune StatusPill), still a floating glass menu: the screen's width less
  // 8 pt a side, 10% taller than before at most, with the React Native activity sheet's row and text
  // sizes (packages/mobile StellaActivityMenu), a little more room per row and a bigger target for the
  // unfold chevron, for a finger.
  phone: {
    menu: { w: Number.POSITIVE_INFINITY, margin: 16, maxH: 564, vh: 0.66 },
    title: 15.5,
    meta: 13,
    label: 12.5,
    step: 14,
    icon: 14,
    iconBox: 16,
    dot: 6,
    rowPy: 8,
    rowPx: 8,
    rowGap: 11,
    radius: radius.lg,
    chevron: 30,
    chevronIcon: 13,
    stepIcon: 12,
    stepIconBox: 14,
    stepGapX: 9,
    stepGap: 6,
    sectionMt: 12,
    sectionMb: 1,
    pad: { top: 12, x: 10, bottom: 12 },
    tracking: 0,
  },
} as const satisfies Record<string, ActivityScale>;

const ScaleContext = createContext<ActivityScale>(ACTIVITY_SCALE.compact);

/** Sizes the activity rows under it take (`ACTIVITY_SCALE.desktop` or `.phone`). */
export function ActivityScaleScope({ scale, children }: { scale: ActivityScale; children?: ReactNode }) {
  return <ScaleContext.Provider value={scale}>{children}</ScaleContext.Provider>;
}

export const useActivityScale = (): ActivityScale => useContext(ScaleContext);

/** The menu's width and tallest height in a window of this size. */
export const activityMenuSize = (scale: ActivityScale, windowW: number, windowH: number) => ({
  w: Math.min(scale.menu.w, windowW - scale.menu.margin),
  maxH: Math.min(windowH * scale.menu.vh, scale.menu.maxH),
});

/** The activity rows' text looks at the scale in effect: `row` and `step` take the letter-spacing the menu inherits (`.app`'s under the shell, `body`'s in a portal), `meta` and `label` their own. */
export function useActivityText() {
  const s = useActivityScale();
  const tracking = s.tracking;
  return useMemo(
    () => ({
      row: { ...look(s.title, 400, { lh: 1.35 }), tracking },
      step: { ...look(s.step, 400, { lh: 1.35 }), tracking },
      meta: look(s.meta, 400, { lh: 1.4, em: 0.01 }),
      label: look(s.label, 500, { lh: 1.35, em: 0.01 }),
    }),
    [s, tracking],
  );
}

/** `.chat-workspace-strip__*` colours shared by the activity rows. */
export const stripLook = (t: Tokens) =>
  derive(t, "workspace-strip", (t) => ({
    hover: mixOklch(t.c.foreground, t.dark ? 7 : 5, "transparent"),
    cell: mixOklch(t.c.foreground, 14, "transparent"),
    cellDone: mixOklch(t.c.foreground, 30, "transparent"),
    cellStopped: mixOklch(t.c.foreground, 10, "transparent"),
    bar: mixOklch(t.c.foreground, 7, "transparent"),
  }));

const LIFECYCLE_ICON: Record<TaskLifecycleStatus, IconData> = {
  running: STATUS_GLYPHS.working,
  completed: STATUS_GLYPHS.done,
  error: STATUS_GLYPHS.error,
  canceled: STATUS_GLYPHS.skipped,
};

/** desktop-ui's `AgentLifecycleStatusIcon`. */
export const AgentLifecycleStatusIcon = memo(function AgentLifecycleStatusIcon({ status, size, strokeWidth, color, opacity }: { status: TaskLifecycleStatus; size: number; strokeWidth?: number; color: string; opacity?: number }) {
  return <Icon icon={LIFECYCLE_ICON[status]} size={size} strokeWidth={strokeWidth} color={color} opacity={opacity} spin={status === "running" ? 1.4 : undefined} />;
});

/** `.chat-workspace-strip__task-icon` in its row: paused, waiting, or the task's lifecycle. */
export const TaskStatusIcon = memo(function TaskStatusIcon({ status, waiting, paused }: { status: TaskItem["status"]; waiting?: boolean; paused?: boolean }) {
  const t = useTokens();
  const s = useActivityScale();
  const box = (child: React.ReactNode) => (
    <box w={s.iconBox} h={Math.round(s.title * 1.4)} center shrink={false} inert>
      {child}
    </box>
  );
  if (paused) return box(<Icon icon={STATUS_GLYPHS.paused} size={s.icon} color={t.c.textMuted} />);
  if (waiting) return box(<Icon icon={STATUS_GLYPHS.waiting} size={s.icon} color={t.c.textBase} />);
  const color = status === "running" ? t.c.textStrong : status === "completed" ? t.c.textWeak : status === "error" ? t.c.destructive : t.c.textWeak;
  return box(<AgentLifecycleStatusIcon status={status} size={s.icon} color={color} opacity={status === "canceled" ? 0.5 : status === "completed" ? 0.8 : undefined} />);
});

/** desktop-ui's `ActivityTaskShimmer`: a top-level task still working shimmers its label. */
export const ActivityTaskLabel = memo(function ActivityTaskLabel({ task, text, isTopLevel, color }: { task: TaskItem; text: string; isTopLevel: boolean; color: string }) {
  const rowText = useActivityText().row;
  // The shimmer is as wide as its parent at most: a box of its own in the row keeps it from running past the menu's edge.
  if (isTopLevel && isActivityTaskWorking(task))
    return (
      <box grow={1} shrink minW={0}>
        <TextShimmer text={text} look={rowText} durationMs={2000} color={color} />
      </box>
    );
  return (
    <text {...rowText} color={color} nowrap truncate minW={0}>
      {text}
    </text>
  );
});

const ELAPSED_STILL_GOING_MS = 2 * 60 * 60 * 1000;

const formatElapsedLabel = (elapsedMs: number) => {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  if (elapsedMs >= ELAPSED_STILL_GOING_MS) return "still going";
  return `${Math.floor(totalMinutes / 60)}h`;
};

const useElapsedRunningLabel = (startedAtMs: number | null) => {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (startedAtMs == null) return undefined;
    let timer = 0;
    const schedule = () => {
      const elapsed = Date.now() - startedAtMs;
      setNowMs(Date.now());
      if (elapsed >= ELAPSED_STILL_GOING_MS) return;
      timer = window.setTimeout(schedule, elapsed < 60_000 ? 1_000 : 60_000);
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [startedAtMs]);
  if (startedAtMs == null) return null;
  return formatElapsedLabel(nowMs - startedAtMs);
};

const compactTaskState = (task: TaskItem) => {
  switch (task.status) {
    case "running":
      return "running";
    case "completed":
      return "done";
    case "error":
      return "failed";
    case "canceled":
      return "stopped";
    default:
      return task.status;
  }
};

const compactTaskTooltip = (task: TaskItem) => {
  const label = task.description.trim() || "Task";
  const detail = (selectLatestAgentAssistantMessage(task.assistantMessages) ?? "").replace(/\s+/g, " ");
  const clipped = detail.length > 120 ? `${detail.slice(0, 117)}…` : detail;
  return `${label} · ${compactTaskState(task)}${clipped ? ` — ${clipped}` : ""}`;
};

const PULSE = { kind: "opacity", essential: true, period: 1.8, low: 0.55, high: 1 } as const;

/** desktop-ui's `CompactChildState`: the helpers as cells (or a bar when many), then their tally. */
export const CompactChildState = memo(function CompactChildState({
  summary,
  prioritizeFailure,
  startedAtMs,
  running = false,
  pulse = false,
  dim = false,
  indent,
}: {
  summary: CompactActivitySummary;
  prioritizeFailure: boolean;
  startedAtMs?: number;
  running?: boolean;
  pulse?: boolean;
  dim?: boolean;
  indent?: number;
}) {
  const t = useTokens();
  const l = stripLook(t);
  const s = useActivityScale();
  const metaText = useActivityText().meta;
  const inset = indent ?? s.iconBox + s.rowGap - 3;
  const statusText = getCompactActivityStatusText(summary, prioritizeFailure);
  const elapsedLabel = useElapsedRunningLabel(running && typeof startedAtMs === "number" ? startedAtMs : null);
  const failure = prioritizeFailure && summary.errorCount > 0;
  const segment = (count: number, fill: string, live = false) =>
    count > 0 ? <box grow={count} w={0} minW={1} h="full" fill={fill} loop={live && pulse ? PULSE : undefined} /> : null;
  return (
    <>
      {summary.usesProgressBar ? (
        <row align="center" gap={8} minW={0} maxW={168} ml={inset} pt={2} opacity={dim ? 0.6 : 1} motion={{ dur: 0.4 }} inert>
          <row grow={1} minW={0} gap={1} h={3} radius={radius.full} clip={radius.full} fill={l.bar}>
            {segment(summary.completedCount, l.cellDone)}
            {segment(summary.runningCount, t.c.foreground, true)}
            {segment(summary.errorCount, t.c.destructive)}
            {segment(summary.canceledCount, l.cellStopped)}
          </row>
          <text {...look(s.meta, 400, { lh: 1 })} color={t.c.textWeak} shrink={false} nowrap>
            {`${summary.completedCount}/${summary.totalCount}`}
          </text>
        </row>
      ) : (
        <row wrap gap={4} maxW={124} ml={inset} pt={1} opacity={dim ? 0.6 : 1} motion={{ dur: 0.4 }}>
          {summary.tasks.map((task, index) => (
            <box
              key={task.id}
              w={4}
              h={4}
              radius={radius.full}
              shrink={false}
              title={compactTaskTooltip(task)}
              fill={task.status === "completed" ? l.cellDone : task.status === "running" ? t.c.foreground : task.status === "error" ? t.c.destructive : task.status === "canceled" ? l.cellStopped : l.cell}
              motion={{ dur: 0.25 }}
              enter={{ opacity: 0, dur: 0.24 + index * 0.014 }}
              loop={task.status === "running" && pulse ? PULSE : undefined}
            />
          ))}
        </row>
      )}
      <text {...metaText} color={failure ? t.c.destructive : t.c.textWeak} ml={inset} minW={0} nowrap truncate>
        {`${statusText}${elapsedLabel ? ` · ${elapsedLabel}` : ""}`}
      </text>
    </>
  );
});

/** desktop-ui's `AgentAssistantUpdates`: the newest progress line a running agent reported. */
export const AgentAssistantUpdates = memo(function AgentAssistantUpdates({ messages, max }: { messages: readonly string[]; max?: number }) {
  const t = useT();
  const tk = useTokens();
  const metaText = useActivityText().meta;
  const newestFirst = [...messages].reverse();
  const visible = typeof max === "number" ? newestFirst.slice(0, max) : newestFirst;
  if (visible.length === 0) return null;
  return (
    <col role="list" label={t("shell.agentProgress.recentTaskUpdates")} gap={2} maxH={104} scrollY pr={2}>
      {visible.map((message, index) => (
        <text
          key={`${messages.length - index}:${message}`}
          {...metaText}
          color={index === 0 ? tk.c.textBase : tk.c.textWeak}
          nowrap
          truncate
          minW={0}
          enter={index === 0 ? { opacity: 0, y: -3, dur: 0.24 } : undefined}
          exit={{ opacity: 0, y: 3, dur: 0.26 }}
        >
          {message}
        </text>
      ))}
    </col>
  );
});
