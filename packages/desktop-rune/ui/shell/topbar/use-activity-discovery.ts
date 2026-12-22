import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { viewAtom } from "@/platform/view-state/view-state";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { topModalRaise } from "../../kit/overlay-floor";
import { deriveTopLevelActivityTasks, type TaskItem } from "@/features/chat/lib/event-transforms";
import type { ActivityModel } from "../workspace/ActivityParts";

const LIMIT = 3;
const SHOW_MS = 6000;
const BURST_MS = 15000;
// Persist familiarity only. A timed peek must never restore as an open menu.
const starts = viewAtom("activity-pill-discovery-starts", 0);

export function useActivityDiscovery(
  conversationId: string | null | undefined,
  tasks: readonly TaskItem[],
  activity: ActivityModel,
  manual: boolean,
) {
  const visible = useDocumentVisible();
  const [peek, setPeek] = useState<string | null>(null);
  const deadline = useRef(0);
  const [hovered, setHovered] = useState(false);
  const [within, setWithin] = useState(false);
  const dismiss = useCallback(() => {
    setPeek(null);
    setHovered(false);
    setWithin(false);
  }, []);
  const observed = useRef({ conversationId, since: Date.now(), seen: new Set<string>(), quietUntil: 0 });
  const entries = activity.workingEntries;
  useEffect(() => {
    if (manual) {
      starts.set(LIMIT);
      dismiss();
      return;
    }
    const state = observed.current;
    const now = Date.now();
    if (state.conversationId !== conversationId) {
      state.conversationId = conversationId;
      state.since = now;
      dismiss();
    }
    if (!visible) dismiss();
    if (starts.get() >= LIMIT) return;
    // Ignore restored activity, history pagination, helper starts and a paused task resuming.
    // The pill's projection already chooses the current attempt and top-level owner.
    const fresh = entries.filter(({ taskId, startedAtMs }) => startedAtMs >= state.since && !state.seen.has(taskId));
    if (!fresh.length) return;
    for (const entry of fresh) state.seen.add(entry.taskId);
    starts.set(Math.min(LIMIT, starts.get() + fresh.length));
    const quiet = now < state.quietUntil;
    state.quietUntil = now + BURST_MS;
    if (quiet || peek || !visible || topModalRaise() || fresh.length < entries.length) return;
    deadline.current = now + SHOW_MS;
    setPeek(fresh[0]!.taskId);
  }, [conversationId, entries, manual, visible, dismiss, peek]);

  const active = peek !== null && entries.some((entry) => entry.taskId === peek);
  const task = useMemo(() => (peek && !manual ? deriveTopLevelActivityTasks(tasks).find((item) => item.id === peek) : undefined), [manual, peek, tasks]);
  const hasTask = !!task;
  useEffect(() => {
    if (!peek) return;
    if (!hasTask || (!active && !hovered && !within)) {
      dismiss();
      return;
    }
    if (hovered || within) return;
    // Reading or keyboard navigation suspends dismissal. On leaving, give a short grace
    // period rather than replaying the entire lesson every time the pointer crosses it.
    const timer = setTimeout(dismiss, Math.max(900, deadline.current - Date.now()));
    return () => clearTimeout(timer);
  }, [peek, hasTask, active, hovered, within, dismiss]);
  return { task, dismiss, setHovered, setWithin };
}
