import { useCallback, useEffect, useMemo, useState } from "react";
import { ledgerThreadTaskStatus } from "@stella/contracts/agent-ledger";
import { agentThreadPause } from "@stella/contracts/agent-pause";
import type { DeviceDestination } from "@stella/contracts/turn-plane/placement";
import { resultWaitingFor, resultWakers } from "@stella/contracts/agent-waiting";
import { CONVERSATION_AGENT_THREADS_MAX } from "@stella/contracts/backend/agent-threads";
import { isPlacementThreadId, placementAliases } from "@stella/contracts/placement-thread-id";
import {
  emptyAgentActivityState,
  foldAgentActivity,
  type AgentActivityRecordInput,
} from "@stella/contracts/conversation-agent-activity";
import type { TaskItem } from "@/features/chat/lib/event-transforms";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { isUnknownBackendView, useBackendView } from "@/platform/backend/use-backend-view";
import { cloudConversationBelongsToOwnerSubject } from "./cloud-conversation-selection";
import type { CloudAgentThread } from "./cloud-api";
import type { ViewResult } from "@stella/contracts/backend/api";
import { compareIds } from "@stella/contracts/compare-ids";
import { translateNow } from "@/shared/i18n";

export const cloudPlacementLabel = (placement: string): string =>
  placement === "computer"
    ? translateNow("cloudActivity.placement.computer")
    : translateNow("cloudActivity.placement.cloud");

export const cloudThreadReport = (
  thread: CloudAgentThread,
): string | undefined => {
  if (thread.resultJson) {
    try {
      const parsed = JSON.parse(thread.resultJson) as { finalText?: string };
      if (typeof parsed.finalText === "string" && parsed.finalText.trim()) {
        return parsed.finalText.trim();
      }
    } catch {
      return thread.resultJson;
    }
  }
  return thread.errorMessage?.trim() || undefined;
};

export const cloudThreadToTask = (
  thread: CloudAgentThread,
  devices?: readonly DeviceDestination[],
): TaskItem => {
  const status = ledgerThreadTaskStatus(thread.status);
  const report = cloudThreadReport(thread);
  const waitingFor =
    thread.status === "waiting"
      ? resultWaitingFor(thread.resultJson) ?? translateNow("cloudActivity.aMessage")
      : thread.status === "running"
        ? thread.waitingFor
        : undefined;
  const wakers = thread.status === "waiting" ? resultWakers(thread.resultJson) : waitingFor ? thread.wakers : undefined;
  const paused = agentThreadPause(thread, devices);
  return {
    id: thread.threadId,
    description: thread.description,
    agentType: thread.agentType || "general",
    ...(thread.parentThreadId ? { parentAgentId: thread.parentThreadId } : {}),
    source: "stella",
    status,
    ...(waitingFor ? { waitingFor, ...(wakers?.length ? { wakers } : {}) } : {}),
    ...(thread.status === "waiting_for_helpers" ? { waitingForHelpers: true } : {}),
    ...(paused ? { paused } : {}),
    startedAtMs: thread.createdAt,
    lastUpdatedAtMs: thread.updatedAt,
    ...(status === "running" ? {} : { completedAtMs: thread.updatedAt }),
    ...(report
      ? {
          assistantMessages: [report],
          assistantMessagesUpdatedAtMs: thread.updatedAt,
        }
      : {}),
  };
};

export type CloudActivity = {
  threads: CloudAgentThread[];
  tasks: TaskItem[];
  placements: ReadonlyMap<string, string>;
  threadsById: ReadonlyMap<string, CloudAgentThread>;
  hasRunning: boolean;
};

const EMPTY_ACTIVITY: CloudActivity = {
  threads: [],
  tasks: [],
  placements: new Map(),
  threadsById: new Map(),
  hasRunning: false,
};

const projectCloudActivity = (
  threads: readonly CloudAgentThread[] | undefined,
  devices: readonly DeviceDestination[] | undefined,
): CloudActivity => {
  if (!threads?.length) return EMPTY_ACTIVITY;
  const tasks: TaskItem[] = [];
  const placements = new Map<string, string>();
  const threadsById = new Map<string, CloudAgentThread>();
  for (const thread of threads) {
    tasks.push(cloudThreadToTask(thread, devices));
    placements.set(thread.threadId, cloudPlacementLabel(thread.placement));
    threadsById.set(thread.threadId, thread);
  }
  return {
    threads: [...threads],
    tasks,
    placements,
    threadsById,
    hasRunning: tasks.some((task) => task.status === "running"),
  };
};

export type CloudConversationActivity = CloudActivity & {
  hasLoaded: boolean;
  ledgerReady: boolean;
  hasOlder: boolean;
  isLoadingOlder: boolean;
  loadOlder: () => void;
};

export const CLOUD_ACTIVITY_PAGE_SIZE = 30;

export const cloudThreadsForOwnerSubject = (
  threads: readonly CloudAgentThread[],
  ownerSubject: string | null,
): CloudAgentThread[] =>
  threads.filter((thread) =>
    cloudConversationBelongsToOwnerSubject(thread, ownerSubject),
  );

export const mergeCloudThreadSnapshots = (
  history: readonly CloudAgentThread[],
  running: readonly CloudAgentThread[],
): CloudAgentThread[] => {
  const byId = new Map(history.map((thread) => [thread.threadId, thread]));
  for (const thread of running) {
    const current = byId.get(thread.threadId);
    if (!current || thread.updatedAt > current.updatedAt) {
      byId.set(thread.threadId, thread);
    }
  }
  return [...byId.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt || compareIds(a.threadId, b.threadId),
  );
};

type AgentThreadPage = {
  status: "loading" | "ready" | "error";
  value: ViewResult<"agentThreads.forConversation"> | undefined;
};

/**
 * The conversation's newest `limit` threads and whether there are older ones. `agentThreads.recent` goes
 * as row changes (one more row than shown says there are more); a server without it gets
 * `agentThreads.forConversation`, the whole page again on each change, as before.
 */
const useAgentThreadPage = (
  conversationId: string | null,
  limit: number,
): AgentThreadPage => {
  const recent = useBackendView(
    "agentThreads.recent",
    conversationId ? { conversationId, limit: limit + 1 } : "skip",
    { keepPreviousValue: true },
  );
  const unknown = isUnknownBackendView(recent);
  const legacy = useBackendView(
    "agentThreads.forConversation",
    conversationId && unknown ? { conversationId, limit } : "skip",
    { keepPreviousValue: true },
  );
  const rows = recent.value;
  // A value kept from an earlier limit is read at the limit it was asked with.
  const shown = useMemo(() => {
    const asked = recent.valueFor ? (JSON.parse(recent.valueFor) as { limit?: number }).limit : undefined;
    return typeof asked === "number" ? asked - 1 : limit;
  }, [limit, recent.valueFor]);
  const value = useMemo(
    () =>
      rows ? { threads: rows.slice(0, shown), hasMore: rows.length > shown } : undefined,
    [rows, shown],
  );
  if (unknown) return { status: legacy.status, value: legacy.value };
  return { status: recent.status, value };
};

export const useCloudConversationActivity = (
  conversationId: string | null,
): CloudConversationActivity => {
  const { isCloudConversationReady, ownerSubject } =
    useCloudConversationSession();
  const enabled = isCloudConversationReady && Boolean(conversationId);
  const [limit, setLimit] = useState(CLOUD_ACTIVITY_PAGE_SIZE);
  useEffect(() => setLimit(CLOUD_ACTIVITY_PAGE_SIZE), [conversationId]);
  const page = useAgentThreadPage(enabled ? conversationId : null, limit);
  const running = useBackendView(
    "agentThreads.running",
    enabled && conversationId ? { conversationId } : "skip",
  );
  const devices = useBackendView("devices.list", enabled ? {} : "skip", {
    keepPreviousValue: true,
  }).value?.devices;
  const pageThreads = page.value?.threads;
  const runningThreads = running.value;
  const ownedThreads = useMemo(
    () =>
      pageThreads
        ? cloudThreadsForOwnerSubject(pageThreads, ownerSubject)
        : undefined,
    [ownerSubject, pageThreads],
  );
  const ownedRunningThreads = useMemo(
    () =>
      runningThreads
        ? cloudThreadsForOwnerSubject(runningThreads, ownerSubject)
        : undefined,
    [ownerSubject, runningThreads],
  );
  const pageOwnedByCurrentScope =
    pageThreads === undefined || ownedThreads?.length === pageThreads.length;
  const runningOwnedByCurrentScope =
    runningThreads === undefined ||
    ownedRunningThreads?.length === runningThreads.length;
  const pageScopeIsCurrent =
    pageOwnedByCurrentScope && runningOwnedByCurrentScope;
  const runningHasLoaded = !enabled || running.status !== "loading";
  const threads = useMemo(
    () =>
      pageScopeIsCurrent
        ? mergeCloudThreadSnapshots(
            ownedThreads ?? [],
            ownedRunningThreads ?? [],
          )
        : undefined,
    [ownedRunningThreads, ownedThreads, pageScopeIsCurrent],
  );
  const hasLoaded =
    pageScopeIsCurrent &&
    runningHasLoaded &&
    (!enabled || page.status !== "loading");
  const isLoadingOlder =
    pageScopeIsCurrent &&
    page.status === "loading" &&
    limit > CLOUD_ACTIVITY_PAGE_SIZE;
  const hasOlder =
    pageScopeIsCurrent &&
    ((page.value?.hasMore ?? false) || isLoadingOlder) &&
    limit < CONVERSATION_AGENT_THREADS_MAX;
  const canLoadMore = page.status === "ready" && page.value?.hasMore === true;
  const ledgerReady =
    enabled &&
    pageScopeIsCurrent &&
    page.value !== undefined &&
    running.value !== undefined;
  const loadOlder = useCallback(() => {
    if (pageScopeIsCurrent && canLoadMore) {
      setLimit((current) =>
        Math.min(current + CLOUD_ACTIVITY_PAGE_SIZE, CONVERSATION_AGENT_THREADS_MAX),
      );
    }
  }, [canLoadMore, pageScopeIsCurrent]);
  return useMemo(
    () => ({
      ...projectCloudActivity(threads, devices),
      hasLoaded,
      ledgerReady,
      hasOlder,
      isLoadingOlder,
      loadOlder,
    }),
    [devices, hasLoaded, hasOlder, isLoadingOlder, ledgerReady, loadOlder, threads],
  );
};

export const mergeCloudConversationTasks = (
  canonical: readonly TaskItem[],
  operational: readonly TaskItem[],
): TaskItem[] => {
  if (canonical.length === 0) return [...operational];
  const aliases = operational.some((task) => isPlacementThreadId(task.id))
    ? placementAliases(canonical.map((task) => task.id))
    : null;
  const canonicalId = (id: string) => aliases?.get(id) ?? id;
  const operationalById = new Map(
    operational.map((task) => [canonicalId(task.id), task] as const),
  );
  const canonicalIds = new Set(canonical.map((task) => task.id));
  const merged = canonical.map((task) => {
    const overlay = operationalById.get(task.id);
    if (!overlay || task.status !== "running") return task;
    const waits = task.waitingFor ? task : overlay;
    const { waitingFor, wakers } = waits;
    const paused = task.paused ?? overlay.paused;
    return {
      ...task,
      ...(paused ? { paused } : {}),
      ...(!waitingFor && overlay.helperAtWork ? { helperAtWork: overlay.helperAtWork } : {}),
      ...(overlay.statusText ? { statusText: overlay.statusText } : {}),
      ...(waitingFor ? { waitingFor, ...(wakers ? { wakers } : {}) } : {}),
      ...(!waitingFor && !paused && overlay.longCall ? { longCall: overlay.longCall } : {}),
      ...(overlay.reasoningText
        ? { reasoningText: overlay.reasoningText }
        : {}),
      ...(overlay.anchorTurnId ? { anchorTurnId: overlay.anchorTurnId } : {}),
    };
  });
  for (const task of operational) {
    if (!canonicalIds.has(canonicalId(task.id))) merged.push(task);
  }
  return merged;
};

export const journalActivityTasks = (
  records: readonly AgentActivityRecordInput[],
): TaskItem[] =>
  [...foldAgentActivity(emptyAgentActivityState(), records).entries.values()].map(
    (entry): TaskItem => ({
      id: entry.agentId,
      description: entry.title,
      agentType: entry.agentType ?? "general",
      source: "stella",
      status: entry.status,
      startedAtMs: entry.createdAtMs,
      lastUpdatedAtMs: entry.updatedAtMs,
      ...(entry.statusText ? { statusText: entry.statusText } : {}),
      ...(entry.completedAtMs !== undefined ? { completedAtMs: entry.completedAtMs } : {}),
    }),
  );
