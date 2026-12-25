import { useEffect, useMemo } from "react";
import type {
  LocalCronSchedule,
  LocalHeartbeatConfigRecord,
} from "@stella/contracts/scheduling";
import { useT } from "@/shared/i18n";
import { useCloudScheduleRevision, useScheduleRows } from "./use-cloud-schedule-revision";

export type ScheduleEntry =
  | {
      kind: "cron";
      id: string;
      name: string;
      enabled: boolean;
      nextRunAtMs: number;
      schedule: LocalCronSchedule;
    }
  | {
      kind: "heartbeat";
      id: string;
      name: string;
      enabled: boolean;
      nextRunAtMs: number;
      intervalMs: number;
    };

const heartbeatDisplayName = (
  record: LocalHeartbeatConfigRecord,
  t: ReturnType<typeof useT>,
): string => {
  const prompt = record.prompt?.trim();
  if (prompt) {
    return prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt;
  }
  return t("global.schedule.checkIn");
};

const sortByNextRun = (entries: ScheduleEntry[]): ScheduleEntry[] =>
  [...entries].sort((a, b) => a.nextRunAtMs - b.nextRunAtMs);

const sameSchedule = (a: LocalCronSchedule, b: LocalCronSchedule): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "at" && b.kind === "at") return a.atMs === b.atMs;
  if (a.kind === "every" && b.kind === "every") return a.everyMs === b.everyMs && a.anchorMs === b.anchorMs;
  if (a.kind === "cron" && b.kind === "cron") return a.expr === b.expr && a.tz === b.tz;
  return false;
};

const sameEntries = (a: readonly ScheduleEntry[], b: readonly ScheduleEntry[]): boolean => {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.kind !== right.kind ||
      left.id !== right.id ||
      left.name !== right.name ||
      left.enabled !== right.enabled ||
      left.nextRunAtMs !== right.nextRunAtMs
    ) {
      return false;
    }
    if (left.kind === "cron" && right.kind === "cron") {
      if (!sameSchedule(left.schedule, right.schedule)) return false;
    } else if (left.kind === "heartbeat" && right.kind === "heartbeat") {
      if (left.intervalMs !== right.intervalMs) return false;
    }
  }
  return true;
};

const EMPTY: ScheduleEntry[] = [];

export function useConversationSchedules(
  conversationId: string | null,
): ScheduleEntry[] {
  const t = useT();
  const [entries, setEntries] = useScheduleRows<ScheduleEntry[]>(EMPTY);
  const cloudRevision = useCloudScheduleRevision(Boolean(conversationId));

  useEffect(() => {
    if (!conversationId || !window.desktop?.schedule) {
      setEntries((prev) => (prev.length === 0 ? prev : EMPTY));
      return;
    }
    const api = window.desktop.schedule;
    let cancelled = false;

    const load = async () => {
      try {
        const [cronList, heartbeatList] = await Promise.all([
          api.listCronJobs(),
          api.listHeartbeats(),
        ]);
        if (cancelled) return;
        const next: ScheduleEntry[] = [];
        for (const cron of cronList) {
          if (cron.conversationId !== conversationId || !cron.enabled) continue;
          next.push({
            kind: "cron",
            id: cron.id,
            name: cron.name?.trim() || t("global.schedule.untitledTask"),
            enabled: cron.enabled,
            nextRunAtMs: cron.nextRunAtMs,
            schedule: cron.schedule,
          });
        }
        for (const heartbeat of heartbeatList) {
          if (heartbeat.conversationId !== conversationId || !heartbeat.enabled) continue;
          next.push({
            kind: "heartbeat",
            id: heartbeat.id,
            name: heartbeatDisplayName(heartbeat, t),
            enabled: heartbeat.enabled,
            nextRunAtMs: heartbeat.nextRunAtMs,
            intervalMs: heartbeat.intervalMs,
          });
        }
        const sorted = next.length > 0 ? sortByNextRun(next) : EMPTY;
        setEntries((prev) => (sameEntries(prev, sorted) ? prev : sorted));
      } catch {
        if (cancelled) return;
        setEntries((prev) => (prev.length === 0 ? prev : EMPTY));
      }
    };

    void load();
    const unsubscribe = api.onUpdated(() => {
      void load();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [conversationId, t, cloudRevision, setEntries]);

  return useMemo(() => (conversationId ? entries : EMPTY), [conversationId, entries]);
}
