import { memo, useEffect, useState, type ReactNode } from "react";
import type { ActivitySnapshot, TaskTrace } from "@stella/contracts/backend/activity";
import { useBackendView, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { localOwnerHost } from "@/platform/backend/local-owner-transport";
import { isPrivateConversationId } from "@/features/chat/services/chat-storage-preference";
import { countActivityRowsNeedingYou, deriveRunningActivityIndicatorEntries, type RunningActivityEntry, type TaskItem } from "@/features/chat/lib/event-transforms";
import { Icon, Icons, type IconData } from "../../kit";
import { useTokens } from "../../theme";
import { translateNow } from "@/shared/i18n";
import { stripLook, useActivityScale, useActivityText } from "./activity-rows";
import { ROW_GLYPHS } from "./status-glyphs";

const EMPTY_STEPS: ActivitySnapshot["steps"] = {};
const EMPTY_TRACE: Readonly<Record<string, TaskTrace>> = {};
const EMPTY_WORKING_ENTRIES: readonly RunningActivityEntry[] = [];
const MAX_TIMEOUT_MS = 2_147_483_647;

const sameWorkingEntries = (a: readonly RunningActivityEntry[], b: readonly RunningActivityEntry[]): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.id !== b[i]!.id || a[i]!.title !== b[i]!.title || a[i]!.startedAtMs !== b[i]!.startedAtMs) return false;
  }
  return true;
};
export type ActivityModel = {
  steps: ActivitySnapshot["steps"];
  trace: Readonly<Record<string, TaskTrace>>;
  workingEntries: readonly RunningActivityEntry[];
  needsYouCount: number;
};

type CachedModel = { snapshot: ActivitySnapshot | undefined; tasks: readonly TaskItem[]; model: ActivityModel };

const modelCache = new Map<string, CachedModel>();
const MAX_CACHED_CONVERSATIONS = 6;

const computeActivity = (snapshot: ActivitySnapshot | undefined, tasks: readonly TaskItem[], conversationId: string | null | undefined): ActivityModel => {
  const cacheKey = conversationId ?? "__none__";
  const prev = modelCache.get(cacheKey);
  if (prev && prev.snapshot === snapshot && prev.tasks === tasks) return prev.model;
  const steps = snapshot?.steps ?? EMPTY_STEPS;
  const trace = snapshot?.trace ?? EMPTY_TRACE;
  const rawEntries = deriveRunningActivityIndicatorEntries(tasks);
  const workingEntries =
    prev && sameWorkingEntries(prev.model.workingEntries, rawEntries) ? prev.model.workingEntries : rawEntries.length === 0 ? EMPTY_WORKING_ENTRIES : rawEntries;
  const needsYouCount = countActivityRowsNeedingYou(tasks);
  const model =
    prev && prev.model.steps === steps && prev.model.trace === trace && prev.model.workingEntries === workingEntries && prev.model.needsYouCount === needsYouCount
      ? prev.model
      : { steps, trace, workingEntries, needsYouCount };
  modelCache.delete(cacheKey);
  modelCache.set(cacheKey, { snapshot, tasks, model });
  while (modelCache.size > MAX_CACHED_CONVERSATIONS) {
    const oldest = modelCache.keys().next().value;
    if (typeof oldest !== "string") break;
    modelCache.delete(oldest);
  }
  return model;
};

const useKeptActivity = (conversationId: string | null): ActivitySnapshot | undefined => {
  const [held, setHeld] = useState<{ conversationId: string; snapshot: ActivitySnapshot } | undefined>();
  useEffect(() => {
    const owner = conversationId ? localOwnerHost() : null;
    if (!owner || !conversationId) return;
    return owner.watch("activity.get", { conversationId }, (frame) => {
      if (frame.t === "value") setHeld({ conversationId, snapshot: frame.value as ActivitySnapshot });
    });
  }, [conversationId]);
  return held && held.conversationId === conversationId ? held.snapshot : undefined;
};

export function useActivity(conversationId: string | null | undefined, tasks: readonly TaskItem[]): ActivityModel {
  const localOwnerMode = useLocalOwnerMode();
  const kept = conversationId && isPrivateConversationId(conversationId) && !localOwnerMode && localOwnerHost() ? conversationId : null;
  const view = useBackendView("activity.get", conversationId && !kept ? { conversationId } : "skip", { keepPreviousValue: true });
  const keptSnapshot = useKeptActivity(kept);
  return computeActivity(kept ? keptSnapshot : view.value, tasks, conversationId);
}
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

const REVEAL_S = 0.24;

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
          label={expanded ? translateNow("shell.workspace.rowCollapse", { title }) : translateNow("shell.workspace.rowExpand", { title })}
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
