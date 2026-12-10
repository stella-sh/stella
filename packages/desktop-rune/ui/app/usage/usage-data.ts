import type { LocalModelUsageRecord } from "@stella/contracts/local-chat";
import { translateNow } from "@/shared/i18n";
import { getCachedDateTimeFormat } from "./format";

export type UsageRange = "24h" | "7d" | "30d" | "all";

export type UsageFilters = {
  conversationId?: string;
  threadId?: string;
  agentType?: string;
  model?: string;
};

export type UsageSummary = {
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  cacheReadRate: number;
};

export type UsageThreadGroup = UsageSummary & {
  threadId: string;
  conversationId: string;
  conversationTitle: string;
  threadName: string;
  agentType: string;
  agentDescription?: string;
  agentDepth?: number;
  parentAgentId?: string;
  firstAt: number;
  lastAt: number;
  models: string[];
};

export type UsageTimelinePoint = UsageSummary & {
  timestamp: number;
  label: string;
};

export const rangeStartMs = (range: UsageRange, now = Date.now()) => {
  if (range === "all") return undefined;
  const hours = range === "24h" ? 24 : range === "7d" ? 24 * 7 : 24 * 30;
  return now - hours * 60 * 60 * 1000;
};

export const filterUsageRecords = (
  records: readonly LocalModelUsageRecord[],
  filters: UsageFilters,
) =>
  records.filter(
    (record) =>
      (!filters.conversationId ||
        record.conversationId === filters.conversationId) &&
      (!filters.threadId || record.threadId === filters.threadId) &&
      (!filters.agentType || record.agentType === filters.agentType) &&
      (!filters.model || record.model === filters.model),
  );

export const summarizeUsage = (
  records: readonly LocalModelUsageRecord[],
): UsageSummary => {
  const summary: UsageSummary = {
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    cacheReadRate: 0,
  };
  for (const record of records) {
    summary.calls += 1;
    summary.inputTokens += record.inputTokens;
    summary.cacheReadTokens += record.cacheReadTokens;
    summary.cacheWriteTokens += record.cacheWriteTokens;
    summary.outputTokens += record.outputTokens;
    summary.reasoningTokens += record.reasoningTokens;
    summary.totalTokens += record.totalTokens;
    summary.totalCostUsd += record.totalCostUsd;
  }
  const promptTokens =
    summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens;
  summary.cacheReadRate =
    promptTokens > 0 ? summary.cacheReadTokens / promptTokens : 0;
  return summary;
};

type ThreadAccumulator = {
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  latest: LocalModelUsageRecord;
  firstAt: number;
  lastAt: number;
  models: Set<string>;
};

export const groupUsageByThread = (
  records: readonly LocalModelUsageRecord[],
): UsageThreadGroup[] => {
  const buckets = new Map<string, ThreadAccumulator>();
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    let acc = buckets.get(record.threadId);
    if (!acc) {
      acc = {
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
        latest: record,
        firstAt: record.timestamp,
        lastAt: record.timestamp,
        models: new Set<string>(),
      };
      buckets.set(record.threadId, acc);
    } else {
      if (record.timestamp > acc.latest.timestamp) acc.latest = record;
      if (record.timestamp < acc.firstAt) acc.firstAt = record.timestamp;
      if (record.timestamp > acc.lastAt) acc.lastAt = record.timestamp;
    }
    acc.calls += 1;
    acc.inputTokens += record.inputTokens;
    acc.cacheReadTokens += record.cacheReadTokens;
    acc.cacheWriteTokens += record.cacheWriteTokens;
    acc.outputTokens += record.outputTokens;
    acc.reasoningTokens += record.reasoningTokens;
    acc.totalTokens += record.totalTokens;
    acc.totalCostUsd += record.totalCostUsd;
    acc.models.add(record.model);
  }
  const groups: UsageThreadGroup[] = [];
  for (const acc of buckets.values()) {
    const promptTokens = acc.inputTokens + acc.cacheReadTokens + acc.cacheWriteTokens;
    const latest = acc.latest;
    groups.push({
      calls: acc.calls,
      inputTokens: acc.inputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      outputTokens: acc.outputTokens,
      reasoningTokens: acc.reasoningTokens,
      totalTokens: acc.totalTokens,
      totalCostUsd: acc.totalCostUsd,
      cacheReadRate: promptTokens > 0 ? acc.cacheReadTokens / promptTokens : 0,
      threadId: latest.threadId,
      conversationId: latest.conversationId,
      conversationTitle: latest.conversationTitle,
      threadName: latest.threadName,
      agentType: latest.agentType,
      ...(latest.agentDescription ? { agentDescription: latest.agentDescription } : {}),
      ...(typeof latest.agentDepth === "number" ? { agentDepth: latest.agentDepth } : {}),
      ...(latest.parentAgentId ? { parentAgentId: latest.parentAgentId } : {}),
      firstAt: acc.firstAt,
      lastAt: acc.lastAt,
      models: [...acc.models],
    });
  }
  groups.sort(
    (a, b) =>
      b.totalCostUsd - a.totalCostUsd ||
      b.totalTokens - a.totalTokens ||
      b.lastAt - a.lastAt,
  );
  return groups;
};

const HOUR_LABEL_OPTS: Intl.DateTimeFormatOptions = {
  hour: "numeric",
  minute: "2-digit",
};
const DAY_LABEL_OPTS: Intl.DateTimeFormatOptions = {
  month: "short",
  day: "numeric",
};
const MONTH_LABEL_OPTS: Intl.DateTimeFormatOptions = {
  month: "short",
  year: "2-digit",
};

type TimelineAccumulator = {
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  totalCostUsd: number;
};

const computeBucketBounds = (
  scratchDate: Date,
  timestamp: number,
  granularity: "hour" | "day" | "month",
): { start: number; end: number } => {
  scratchDate.setTime(timestamp);
  if (granularity === "hour") {
    scratchDate.setMinutes(0, 0, 0);
    const start = scratchDate.getTime();
    scratchDate.setHours(scratchDate.getHours() + 1);
    return { start, end: scratchDate.getTime() };
  }
  if (granularity === "day") {
    scratchDate.setHours(0, 0, 0, 0);
    const start = scratchDate.getTime();
    scratchDate.setDate(scratchDate.getDate() + 1);
    return { start, end: scratchDate.getTime() };
  }
  scratchDate.setDate(1);
  scratchDate.setHours(0, 0, 0, 0);
  const start = scratchDate.getTime();
  scratchDate.setMonth(scratchDate.getMonth() + 1);
  return { start, end: scratchDate.getTime() };
};

export const buildUsageTimeline = (
  records: readonly LocalModelUsageRecord[],
  range: UsageRange,
): UsageTimelinePoint[] => {
  if (records.length === 0) return [];
  let first = records[0].timestamp;
  let last = records[0].timestamp;
  for (let i = 1; i < records.length; i++) {
    const ts = records[i].timestamp;
    if (ts < first) first = ts;
    if (ts > last) last = ts;
  }
  const spanDays = (last - first) / (24 * 60 * 60 * 1000);
  const granularity =
    range === "24h"
      ? "hour"
      : range === "all" && spanDays > 120
        ? "month"
        : "day";

  const scratchDate = new Date(0);
  let lastStart = Number.NaN;
  let lastEnd = Number.NaN;
  const buckets = new Map<number, TimelineAccumulator>();

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const ts = record.timestamp;
    let key: number;
    if (ts >= lastStart && ts < lastEnd) {
      key = lastStart;
    } else {
      const bounds = computeBucketBounds(scratchDate, ts, granularity);
      lastStart = bounds.start;
      lastEnd = bounds.end;
      key = bounds.start;
    }
    let acc = buckets.get(key);
    if (!acc) {
      acc = {
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        totalCostUsd: 0,
      };
      buckets.set(key, acc);
    }
    acc.calls += 1;
    acc.inputTokens += record.inputTokens;
    acc.cacheReadTokens += record.cacheReadTokens;
    acc.cacheWriteTokens += record.cacheWriteTokens;
    acc.outputTokens += record.outputTokens;
    acc.reasoningTokens += record.reasoningTokens;
    acc.totalTokens += record.totalTokens;
    acc.totalCostUsd += record.totalCostUsd;
  }

  const labelFmt =
    granularity === "hour"
      ? getCachedDateTimeFormat(undefined, "usage:hour", HOUR_LABEL_OPTS)
      : granularity === "month"
        ? getCachedDateTimeFormat(undefined, "usage:month", MONTH_LABEL_OPTS)
        : getCachedDateTimeFormat(undefined, "usage:day", DAY_LABEL_OPTS);

  return [...buckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([timestamp, acc]) => {
      const promptTokens = acc.inputTokens + acc.cacheReadTokens + acc.cacheWriteTokens;
      return {
        calls: acc.calls,
        inputTokens: acc.inputTokens,
        cacheReadTokens: acc.cacheReadTokens,
        cacheWriteTokens: acc.cacheWriteTokens,
        outputTokens: acc.outputTokens,
        reasoningTokens: acc.reasoningTokens,
        totalTokens: acc.totalTokens,
        totalCostUsd: acc.totalCostUsd,
        cacheReadRate: promptTokens > 0 ? acc.cacheReadTokens / promptTokens : 0,
        timestamp,
        label: labelFmt.format(timestamp),
      };
    });
};

export const executionLabel = (
  record: Pick<LocalModelUsageRecord, "agentType" | "agentDepth">,
) => {
  if (record.agentType === "orchestrator") return translateNow("app.usage.execution.orchestrator");
  if ((record.agentDepth ?? 0) > 1) return translateNow("app.usage.execution.subAgent");
  return translateNow("app.usage.execution.agent");
};
