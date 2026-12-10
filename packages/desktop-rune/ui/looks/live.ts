import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import type { LocalCronJobRecord } from "@stella/contracts/scheduling";
import { cronJobOfScheduleRow } from "@stella/contracts/schedule-records";
import { isViewPath } from "@stella/views/paths";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { deriveTopLevelActivityTasks } from "@/features/chat/lib/event-transforms";
import { useFileViewer } from "@/features/workspace-display/file-viewer-store";
import { useDisplayTabList } from "@/features/workspace-display/tab-store";
import type { DisplayTabKind } from "@/features/workspace-display/types";
import { useWorkFileEntries } from "@/features/workspace-display/work-files";
import { splitWorkFiles } from "@/features/workspace-display/file-kinds";
import { useAuthSessionState } from "@/global/auth/hooks/use-auth-session-state";
import { useBackendView } from "@/platform/backend/use-backend-view";
import { useDocumentVisible } from "@/shared/hooks/use-document-visible";
import { useT } from "@/shared/i18n";
import { openIndexedView } from "../apps/open-indexed-view";
import { useIndexedViews, viewKindOf } from "../apps/view-kind";
import { useMinimizedTray } from "../shell/dock/minimized-tray-store";
import { useActivity } from "../shell/workspace/ActivityParts";

const RECENTLY_DONE_MS = 30 * 60 * 1000;

export function useTasksSummary(): { running: number; any: boolean } {
  const chat = useChatRuntime();
  const conversationId = useUiState().state.conversationId;
  const tasks = chat.conversation.tasks;
  const running = useActivity(conversationId, tasks).workingEntries.length;
  const any = useMemo(() => deriveTopLevelActivityTasks(tasks).some((task) => task.status === "running"), [tasks]);
  return { running, any };
}

export type DoneTask = { id: string; title: string; at: number };

export function useRecentlyDoneTasks(): DoneTask[] {
  const t = useT();
  const tasks = useChatRuntime().conversation.tasks;
  const now = useMinute();
  return useMemo(
    () =>
      deriveTopLevelActivityTasks(tasks)
        .filter((task) => task.status === "completed" && task.completedAtMs !== undefined && now - task.completedAtMs <= RECENTLY_DONE_MS)
        .map((task) => ({ id: task.id, title: task.description.trim() || task.agentType || t("app.chat.focus.agentFallback"), at: task.completedAtMs! }))
        .sort((a, b) => b.at - a.at),
    [now, t, tasks],
  );
}

export type AppRow = { key: string; title: string; icon: string | null; lit: boolean; open: () => void };
export function useAppRows(): AppRow[] {
  const views = useIndexedViews().value;
  const viewer = useFileViewer();
  const { tabs } = useDisplayTabList();
  return useMemo(() => {
    const shown = tabs.find((tab) => tab.id === viewer.fileId);
    const openPath = shown?.payload?.kind === "canvas-html" ? shown.payload.filePath : null;
    const all = views ?? [];
    const line = (view: (typeof all)[number]): AppRow => ({
      key: view.id,
      title: view.title,
      icon: view.icon,
      lit: openPath === view.filePath,
      open: () => void openIndexedView(view),
    });
    return [
      ...all.filter((view) => viewKindOf(view) === "app").map(line),
      ...all.filter((view) => viewKindOf(view) !== "app").map(line),
    ];
  }, [tabs, viewer.fileId, views]);
}

export type FileRow = { id: string; title: string; kind: DisplayTabKind; payload?: DisplayTabPayload; tabId?: string; lit: boolean; at: number };
export function useFileRows(): FileRow[] {
  const entries = splitWorkFiles(useWorkFileEntries()).everyday;
  const viewer = useFileViewer();
  const { tabs } = useDisplayTabList();
  const tray = useMinimizedTray();
  return useMemo(() => {
    const out: FileRow[] = [];
    const seen = new Set<string>();
    const pathsOf = (payload: DisplayTabPayload | undefined, filePath?: string): string[] =>
      [payload?.cloudDrivePath, filePath, payload && "filePath" in payload ? String(payload.filePath) : undefined].filter((path): path is string => Boolean(path));
    const minimized = new Set(tray.items.filter((item) => item.id !== tray.activeId).map((item) => item.id));
    const now = Date.now();
    for (const tab of tabs) {
      if (tab.kind === "trash") continue;
      if (tab.payload?.kind === "canvas-html" && isViewPath(tab.payload.filePath)) continue;
      const open = viewer.fileId === tab.id;
      if (!open && !minimized.has(tab.id)) continue;
      for (const path of pathsOf(tab.payload)) seen.add(path);
      out.push({ id: tab.id, title: tab.title, kind: tab.kind, tabId: tab.id, lit: open, at: now + (open ? 2 : 1) });
    }
    for (const entry of entries) {
      if (entry.filePath && isViewPath(entry.filePath)) continue;
      const paths = pathsOf(entry.payload, entry.filePath);
      if (paths.some((path) => seen.has(path)) || seen.has(entry.id)) continue;
      for (const path of paths) seen.add(path);
      seen.add(entry.id);
      out.push({ id: entry.id, title: entry.title, kind: entry.kind, payload: entry.payload, lit: false, at: entry.createdAt });
    }
    return out.sort((a, b) => b.at - a.at);
  }, [entries, tabs, tray.activeId, tray.items, viewer.fileId]);
}

const minuteListeners = new Set<() => void>();
let minute = Date.now();
let minuteTimer: ReturnType<typeof setInterval> | undefined;

const watchMinute = (listener: () => void) => {
  minuteListeners.add(listener);
  if (minuteListeners.size === 1) {
    minute = Date.now();
    minuteTimer = setInterval(() => {
      minute = Date.now();
      for (const each of minuteListeners) each();
    }, 60_000);
  }
  return () => {
    minuteListeners.delete(listener);
    if (minuteListeners.size === 0) clearInterval(minuteTimer);
  };
};
const noWatch = () => () => {};

export function useMinute(): number {
  const visible = useDocumentVisible();
  return useSyncExternalStore(visible ? watchMinute : noWatch, () => minute);
}

export function useUpcomingSchedules(): LocalCronJobRecord[] {
  const { hasConnectedAccount } = useAuthSessionState();
  const desktop = typeof window !== "undefined" ? window.desktop?.schedule : undefined;
  const [local, setLocal] = useState<LocalCronJobRecord[]>([]);
  useEffect(() => {
    if (!desktop) return;
    let live = true;
    const load = () =>
      desktop
        .listCronJobs()
        .then((jobs) => {
          if (live) setLocal(jobs);
        })
        .catch(() => undefined);
    void load();
    const off = desktop.onUpdated(() => void load());
    return () => {
      live = false;
      off();
    };
  }, [desktop]);
  const cloud = useBackendView("schedules.list", !desktop && hasConnectedAccount ? {} : "skip").value;
  return useMemo(() => {
    const jobs = desktop ? local : (cloud ?? []).map(cronJobOfScheduleRow);
    return jobs.filter((job) => job.enabled).sort((a, b) => a.nextRunAtMs - b.nextRunAtMs);
  }, [cloud, desktop, local]);
}

