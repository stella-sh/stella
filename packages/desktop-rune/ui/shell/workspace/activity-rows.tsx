import { createContext, memo, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { getCompactActivityStatusText, isActivityTaskWorking, type CompactActivitySummary, type TaskItem } from "@/features/chat/lib/event-transforms";
import { selectLatestAgentAssistantMessage } from "@/features/chat/lib/agent-assistant-summary";
import type { TaskLifecycleStatus } from "@stella/contracts/agent-runtime";
import { translateNow, useT } from "@/shared/i18n";
import { Icon, type IconData } from "../../kit";
import { alpha, APP_TRACKING, derive, fontSize, look, mixOklch, useTokens, type Tokens, radius } from "../../theme";
import { useStatusMotion } from "../../chat/use-status-motion";
import { TextShimmer } from "../../chat/TextShimmer";
import { usePanelOpening } from "../topbar/chrome";
import { STATUS_GLYPHS } from "./status-glyphs";


export type ActivityScale = {
  menu: { w: number; margin: number; maxH: number; vh: number };
  title: number;
  meta: number;
  label: number;
  icon: number;
  iconBox: number;
  dot: number;
  rowPy: number;
  rowPx: number;
  rowGap: number;
  radius: number;
  chevron: number;
  chevronIcon: number;
  sectionMt: number;
  sectionMb: number;
  pad: { top: number; x: number; bottom: number };
  tracking: number;
};

export const ACTIVITY_SCALE = {
  compact: {
    menu: { w: 352, margin: 32, maxH: 512, vh: 0.6 },
    title: fontSize.base,
    meta: fontSize.xs,
    label: fontSize.xs,
    icon: 14,
    iconBox: 16,
    dot: 6,
    rowPy: 6,
    rowPx: 6,
    rowGap: 10,
    radius: radius.md,
    chevron: 24,
    chevronIcon: 13,
    sectionMt: 12,
    sectionMb: 3,
    pad: { top: 12, x: 14, bottom: 14 },
    tracking: APP_TRACKING,
  },
  desktop: {
    menu: { w: 424, margin: 32, maxH: 564, vh: 0.66 },
    title: 14,
    meta: 12,
    label: 12,
    icon: 15,
    iconBox: 18,
    dot: 7,
    rowPy: 7,
    rowPx: 7,
    rowGap: 11,
    radius: radius.md,
    chevron: 28,
    chevronIcon: 14,
    sectionMt: 14,
    sectionMb: 4,
    pad: { top: 12, x: 14, bottom: 14 },
    tracking: 0,
  },
  phone: {
    menu: { w: Number.POSITIVE_INFINITY, margin: 16, maxH: 564, vh: 0.66 },
    title: 15.5,
    meta: 13,
    label: 12.5,
    icon: 14,
    iconBox: 16,
    dot: 6,
    rowPy: 8,
    rowPx: 8,
    rowGap: 11,
    radius: radius.lg,
    chevron: 30,
    chevronIcon: 13,
    sectionMt: 12,
    sectionMb: 1,
    pad: { top: 12, x: 10, bottom: 12 },
    tracking: 0,
  },
} as const satisfies Record<string, ActivityScale>;

const ScaleContext = createContext<ActivityScale>(ACTIVITY_SCALE.compact);

// One deadline for the whole phone panel, not a separate timer for every running task.
const RowMotion = createContext(true);

export function ActivityScaleScope({ scale, children }: { scale: ActivityScale; children?: ReactNode }) {
  const opening = usePanelOpening();
  const moving = useStatusMotion(scale === ACTIVITY_SCALE.phone ? "panel" : null, opening);
  return <ScaleContext.Provider value={scale}><RowMotion.Provider value={moving}>{children}</RowMotion.Provider></ScaleContext.Provider>;
}

export const useActivityScale = (): ActivityScale => useContext(ScaleContext);

export const activityMenuSize = (scale: ActivityScale, windowW: number, windowH: number) => ({
  w: Math.min(scale.menu.w, windowW - scale.menu.margin),
  maxH: Math.min(windowH * scale.menu.vh, scale.menu.maxH),
});

export function useActivityText() {
  const s = useActivityScale();
  const tracking = s.tracking;
  return useMemo(
    () => ({
      row: { ...look(s.title, 400, { lh: 1.35 }), tracking },
      meta: look(s.meta, 400, { lh: 1.4, em: 0.01 }),
      label: look(s.label, 500, { lh: 1.35, em: 0.01 }),
    }),
    [s, tracking],
  );
}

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
/** `paused` holds a running spinner still (while its panel morphs open); `opacity` tints the glyph rather than fading a layer. */
export const AgentLifecycleStatusIcon = memo(function AgentLifecycleStatusIcon({ status, size, strokeWidth, color, opacity, paused = false }: { status: TaskLifecycleStatus; size: number; strokeWidth?: number; color: string; opacity?: number; paused?: boolean }) {
  const tint = opacity !== undefined && opacity < 1 ? alpha(color, opacity) : color;
  return <Icon icon={LIFECYCLE_ICON[status]} size={size} strokeWidth={strokeWidth} color={tint} spin={status === "running" && !paused ? 1.4 : undefined} />;
});

export const TaskStatusIcon = memo(function TaskStatusIcon({ status, waiting, paused }: { status: TaskItem["status"]; waiting?: boolean; paused?: boolean }) {
  const t = useTokens();
  const s = useActivityScale();
  const moving = useContext(RowMotion);
  const box = (child: React.ReactNode) => (
    <box w={s.iconBox} h={Math.round(s.title * 1.4)} center shrink={false} inert>
      {child}
    </box>
  );
  if (paused) return box(<Icon icon={STATUS_GLYPHS.paused} size={s.icon} color={t.c.textMuted} />);
  if (waiting) return box(<Icon icon={STATUS_GLYPHS.waiting} size={s.icon} color={t.c.textBase} />);
  const color = status === "running" ? t.c.textStrong : status === "completed" ? t.c.textWeak : status === "error" ? t.c.destructive : t.c.textWeak;
  return box(<AgentLifecycleStatusIcon status={status} size={s.icon} color={color} opacity={status === "canceled" ? 0.5 : status === "completed" ? 0.8 : undefined} paused={!moving} />);
});

export const ActivityTaskLabel = memo(function ActivityTaskLabel({ task, text, isTopLevel, color }: { task: TaskItem; text: string; isTopLevel: boolean; color: string }) {
  const rowText = useActivityText().row;
  const moving = useContext(RowMotion);
  // The shimmer is as wide as its parent at most: a box of its own in the row keeps it from running past the menu's edge.
  if (isTopLevel && isActivityTaskWorking(task))
    return (
      <box grow={1} shrink minW={0}>
        <TextShimmer text={text} look={rowText} durationMs={2000} color={color} active={moving} />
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
  if (totalSeconds < 60) return translateNow("shell.workspace.elapsed.seconds", { count: totalSeconds });
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return translateNow("shell.workspace.elapsed.minutes", { count: totalMinutes });
  if (elapsedMs >= ELAPSED_STILL_GOING_MS) return translateNow("shell.workspace.elapsed.stillGoing");
  return translateNow("shell.workspace.elapsed.hours", { count: Math.floor(totalMinutes / 60) });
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
      return translateNow("shell.workspace.taskState.running");
    case "completed":
      return translateNow("shell.workspace.taskState.done");
    case "error":
      return translateNow("shell.workspace.taskState.failed");
    case "canceled":
      return translateNow("shell.workspace.taskState.stopped");
    default:
      return task.status;
  }
};

const compactTaskTooltip = (task: TaskItem) => {
  const label = task.description.trim() || translateNow("shell.workspace.taskFallback");
  const detail = (selectLatestAgentAssistantMessage(task.assistantMessages) ?? "").replace(/\s+/g, " ");
  const clipped = detail.length > 120 ? `${detail.slice(0, 117)}…` : detail;
  return clipped
    ? translateNow("shell.workspace.taskTooltipWithDetail", { label, state: compactTaskState(task), detail: clipped })
    : translateNow("shell.workspace.taskTooltip", { label, state: compactTaskState(task) });
};

const PULSE = { kind: "opacity", essential: true, period: 1.8, low: 0.55, high: 1 } as const;

export const CompactChildState = memo(function CompactChildState({
  summary,
  prioritizeFailure,
  startedAtMs,
  running = false,
  pulse: wantsPulse = false,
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
  const pulse = useContext(RowMotion) && wantsPulse;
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
        {elapsedLabel ? translateNow("shell.workspace.statusWithElapsed", { status: statusText, elapsed: elapsedLabel }) : statusText}
      </text>
    </>
  );
});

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
