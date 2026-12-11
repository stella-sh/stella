import { Button, EmptyState, Icons } from "../kit";
import { usageLayout, useUsage, type UsageLayout } from "./usage.styles";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LocalModelUsagePage, LocalModelUsageRecord } from "@stella/contracts/local-chat";
import { useT } from "@/shared/i18n";
import {
  buildUsageTimeline,
  executionLabel,
  filterUsageRecords,
  groupUsageByThread,
  rangeStartMs,
  summarizeUsage,
  type UsageRange,
} from "@/app/usage/usage-data";
import { threadLabel } from "@/app/usage/format";
import {
  fetchUsagePage,
  isStaleUsageRequestError,
  readCachedUsagePage,
  readUsageCacheEpoch,
  subscribeUsageCacheReset,
} from "./usage-cache";
import { UsageFiltersBar, type UsageSearchPatch } from "./UsageFiltersBar";
import { UsageSummaryCards } from "./UsageSummaryCards";
import { UsageTimelineChart } from "./UsageTimelineChart";
import { UsageThreadsTable } from "./UsageThreadsTable";
import { UsageCallsTable } from "./UsageCallsTable";

const EMPTY_PAGE: LocalModelUsagePage = { records: [], truncated: false };

type UsageFiltersState = {
  range: UsageRange;
  conversation?: string;
  thread?: string;
  agent?: string;
  model?: string;
};

export function UsagePanel() {
  const s = useUsage();
  const t = useT();
  const [filters, setFilters] = useState<UsageFiltersState>({ range: "7d" });
  const initialCached = readCachedUsagePage("7d");
  const [basePage, setBasePage] = useState<LocalModelUsagePage>(() => initialCached ?? EMPTY_PAGE);
  const [scoped, setScoped] = useState<{
    key: string;
    page: LocalModelUsagePage;
  } | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">(() => (initialCached ? "ready" : "loading"));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [width, setWidth] = useState(0);
  const fetchingRef = useRef(false);
  const forceNextRef = useRef(false);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);
  const refresh = useCallback(() => {
    forceNextRef.current = true;
    setRefreshKey((value) => value + 1);
  }, []);
  const isActive = true;
  const isActiveRef = useRef(isActive);
  const pendingWhileHiddenRef = useRef(false);
  const refreshRef = useRef<() => void>(() => {});

  useEffect(
    () =>
      subscribeUsageCacheReset(() => {
        loadSeqRef.current += 1;
        fetchingRef.current = false;
        setBasePage(EMPTY_PAGE);
        setScoped(null);
        setError("");
        setPhase("loading");
        setRefreshing(false);
        forceNextRef.current = true;
        setRefreshKey((value) => value + 1);
      }),
    [],
  );

  const range = filters.range;
  const load = useCallback(
    async (force = false) => {
      const seq = ++loadSeqRef.current;
      const epoch = readUsageCacheEpoch();
      const api = window.desktop?.localChat;
      if (!api?.listModelUsage) {
        setError(t("app.usage.desktopOnly"));
        setPhase("error");
        return;
      }
      const cached = readCachedUsagePage(range);
      if (cached) {
        setBasePage(cached);
        setScoped(null);
        setPhase("ready");
      } else {
        setBasePage(EMPTY_PAGE);
        setScoped(null);
        setPhase("loading");
      }
      fetchingRef.current = true;
      setRefreshing(true);
      try {
        const next = await fetchUsagePage(range, { force });
        if (!mountedRef.current || loadSeqRef.current !== seq || readUsageCacheEpoch() !== epoch) {
          return;
        }
        setBasePage(next);
        setError("");
        setPhase("ready");
      } catch (cause) {
        if (
          !mountedRef.current ||
          loadSeqRef.current !== seq ||
          readUsageCacheEpoch() !== epoch ||
          isStaleUsageRequestError(cause)
        ) {
          return;
        }
        if (!cached) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setPhase("error");
        }
      } finally {
        if (mountedRef.current && loadSeqRef.current === seq) {
          fetchingRef.current = false;
          setRefreshing(false);
        }
      }
    },
    [range, t],
  );

  useEffect(() => {
    const force = forceNextRef.current;
    forceNextRef.current = false;
    void load(force);
  }, [load, refreshKey]);

  const scopedKey = `${filters.conversation ?? ""}|${filters.thread ?? ""}|${range}`;
  const needsScopedPage =
    basePage.truncated && Boolean(filters.conversation || filters.thread);
  useEffect(() => {
    if (!needsScopedPage) {
      setScoped(null);
      return;
    }
    const api = window.desktop?.localChat;
    if (!api?.listModelUsage) return;
    const epoch = readUsageCacheEpoch();
    let cancelled = false;
    void api
      .listModelUsage({
        fromMs: rangeStartMs(range),
        limit: 10_000,
        conversationId: filters.conversation,
        threadId: filters.thread,
      })
      .then((page) => {
        if (!cancelled && readUsageCacheEpoch() === epoch) setScoped({ key: scopedKey, page });
      })
      .catch((cause: unknown) => {
        if (cancelled || readUsageCacheEpoch() !== epoch) return;
        setError(cause instanceof Error ? cause.message : String(cause));
        setPhase("error");
      });
    return () => {
      cancelled = true;
    };
  }, [
    basePage,
    needsScopedPage,
    range,
    scopedKey,
    filters.conversation,
    filters.thread,
  ]);

  useEffect(() => {
    let timeout = 0;
    const refresh = () => {
      if (!isActiveRef.current) {
        pendingWhileHiddenRef.current = true;
        return;
      }
      if (fetchingRef.current) {
        timeout = window.setTimeout(refresh, 2000);
        return;
      }
      forceNextRef.current = true;
      setRefreshKey((value) => value + 1);
    };
    refreshRef.current = refresh;
    const queueRefresh = () => {
      if (!isActiveRef.current) {
        pendingWhileHiddenRef.current = true;
        return;
      }
      window.clearTimeout(timeout);
      timeout = window.setTimeout(refresh, 2000);
    };
    const removeChat = window.desktop?.localChat?.onUpdated?.(queueRefresh);
    return () => {
      window.clearTimeout(timeout);
      removeChat?.();
    };
  }, []);

  useEffect(() => {
    isActiveRef.current = isActive;
    if (!isActive || !pendingWhileHiddenRef.current) return;
    pendingWhileHiddenRef.current = false;
    refreshRef.current();
  }, [isActive]);

  const baseRecords = basePage.records;
  const activePage =
    scoped && scoped.key === scopedKey ? scoped.page : basePage;

  const records = useMemo(
    () =>
      filterUsageRecords(activePage.records, {
        conversationId: filters.conversation,
        threadId: filters.thread,
        agentType: filters.agent,
        model: filters.model,
      }),
    [
      activePage,
      filters.agent,
      filters.conversation,
      filters.model,
      filters.thread,
    ],
  );
  const summary = useMemo(() => summarizeUsage(records), [records]);
  const threads = useMemo(() => groupUsageByThread(records), [records]);
  const timeline = useMemo(
    () => buildUsageTimeline(records, range),
    [range, records],
  );

  const updateSearch = useCallback((patch: UsageSearchPatch) => {
    setFilters((current) => ({ ...current, ...patch }));
  }, []);
  const selectThread = useCallback(
    (conversationId: string, threadId: string) =>
      updateSearch({ conversation: conversationId, thread: threadId }),
    [updateSearch],
  );

  const selectedThread = filters.thread
    ? (baseRecords.find((record) => record.threadId === filters.thread) ??
      records.find((record) => record.threadId === filters.thread))
    : undefined;

  const usage = usageLayout(width);
  const retry = (
    <Button variant="ghost" size="sm" onPress={() => void load(true)}>
      {t("app.usage.tryAgain")}
    </Button>
  );

  return (
        <col {...s.usageScreen} aria-busy={phase === "loading" || undefined} onSize={(r) => setWidth(r.w)}>
          {usage.narrow ? (
            <col {...s.usageHeader} {...s.usageHeaderNarrow}>
              <text {...s.usageHeaderText}>{t("app.usage.intro")}</text>
              <box selfAlign="start">
                <Button id="usage-refresh" variant="ghost" size="sm" icon={Icons.stella.RefreshCw} busy={refreshing} label={t("app.usage.refreshLabel")} title={t("app.usage.refreshLabel")} onPress={refresh}>
                  {t("app.usage.refresh")}
                </Button>
              </box>
            </col>
          ) : (
            <row {...s.usageHeader}>
              <text {...s.usageHeaderText}>{t("app.usage.intro")}</text>
              <Button id="usage-refresh" variant="ghost" size="sm" icon={Icons.stella.RefreshCw} busy={refreshing} label={t("app.usage.refreshLabel")} title={t("app.usage.refreshLabel")} onPress={refresh}>
                {t("app.usage.refresh")}
              </Button>
            </row>
          )}

          <UsageFiltersBar layout={usage} range={range} conversation={filters.conversation} thread={filters.thread} agent={filters.agent} model={filters.model} records={baseRecords} onSearchChange={updateSearch} />

          {selectedThread ? <UsageSelection layout={usage} record={selectedThread} onViewAll={() => updateSearch({ thread: undefined })} /> : null}

          {phase === "loading" ? (
            <col {...s.usageState} role="status">
              <text {...s.usageStateText}>{t("app.usage.loading")}</text>
            </col>
          ) : phase === "error" ? (
            <col {...s.usageState} role="alert">
              <text {...s.usageStateTitle}>{t("app.usage.loadError")}</text>
              <text {...s.usageStateText}>{error}</text>
              {retry}
            </col>
          ) : records.length === 0 ? (
            <EmptyState id="usage-empty" motif="views" size="compact" title={t("app.usage.emptyTitle")} body={t("app.usage.emptyBody")} />
          ) : (
            <>
              {activePage.truncated ? (
                <row {...s.usageWarning} role="status">
                  <text {...s.usageWarningText}>{t("app.usage.truncatedWarning")}</text>
                </row>
              ) : null}

              <UsageSummaryCards layout={usage} summary={summary} />
              <UsageTimelineChart timeline={timeline} height={usage.wide ? 230 : 210} />
              <UsageThreadsTable threads={threads} onSelectThread={selectThread} />
              <UsageCallsTable records={records} onSelectThread={selectThread} />
            </>
          )}
        </col>
  );
}

function UsageSelection({ layout, record, onViewAll }: { layout: UsageLayout; record: LocalModelUsageRecord; onViewAll: () => void }) {
  const s = useUsage();
  const t = useT();
  const Box = layout.wide ? "row" : "col";
  return (
    <Box {...s.usageSelection} {...(layout.wide ? s.usageSelectionWide : null)} label={t("app.usage.selectedThread")}>
      <row {...s.usageSelectionInfo} {...(layout.wide ? s.usageSelectionInfoWide : null)}>
        <text {...s.usageSelectionKind}>{executionLabel(record)}</text>
        <text {...s.usageSelectionName}>{threadLabel(record)}</text>
        <text {...s.usageSelectionId} {...(layout.wide ? s.usageSelectionIdWide : null)}>{record.threadId}</text>
      </row>
      <Button variant="ghost" size="sm" onPress={onViewAll}>
        {t("app.usage.viewAllThreads")}
      </Button>
    </Box>
  );
}
