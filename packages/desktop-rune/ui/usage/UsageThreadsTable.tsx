import { Button } from "../kit";
import { useUsage } from "./usage.styles";
import { memo, useMemo, useState, type ReactNode } from "react";
import { useLocale, useT } from "@/shared/i18n";
import { executionLabel, type UsageThreadGroup } from "@/app/usage/usage-data";
import { formatCost, formatPercent, formatTokens, shortId, threadLabel } from "@/app/usage/format";
import { UsageCellText, UsagePanel, UsageTable, type UsageColumn } from "./UsageTable";

const INITIAL_THREADS = 25;
const VISIBLE_SLICE_IDS = new WeakMap<readonly UsageThreadGroup[], number>();
let nextVisibleSliceId = 1;
const sliceIdFor = (slice: readonly UsageThreadGroup[]): number => {
  let id = VISIBLE_SLICE_IDS.get(slice);
  if (id === undefined) {
    id = nextVisibleSliceId++;
    VISIBLE_SLICE_IDS.set(slice, id);
  }
  return id;
};

type UsageThreadsTableProps = {
  threads: UsageThreadGroup[];
  onSelectThread: (conversationId: string, threadId: string) => void;
};

export const UsageThreadsTable = memo(function UsageThreadsTable({ threads, onSelectThread }: UsageThreadsTableProps) {
  const s = useUsage();
  const t = useT();
  const locale = useLocale();
  const [prevThreads, setPrevThreads] = useState(threads);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_THREADS);
  if (prevThreads !== threads) {
    setPrevThreads(threads);
    if (visibleLimit !== INITIAL_THREADS) setVisibleLimit(INITIAL_THREADS);
  }
  const effectiveLimit = prevThreads !== threads ? INITIAL_THREADS : visibleLimit;
  const visible = useMemo(() => threads.slice(0, effectiveLimit), [threads, effectiveLimit]);
  const link = s.usageThreadLink;
  const rowContentH = (link.py as number) * 2 + (link.gap as number) * 2 + (s.usageThreadLinkKind.lineHeight as number) + (s.usageThreadLinkName.lineHeight as number) + (s.usageThreadLinkId.lineHeight as number);

  const columns = useMemo<UsageColumn[]>(() => {
    const execCells: ReactNode[] = new Array(visible.length);
    const modelCells: ReactNode[] = new Array(visible.length);
    const callsCells: ReactNode[] = new Array(visible.length);
    const tokensCells: ReactNode[] = new Array(visible.length);
    const cacheCells: ReactNode[] = new Array(visible.length);
    const costCells: ReactNode[] = new Array(visible.length);

    for (let i = 0; i < visible.length; i++) {
      const thread = visible[i];
      const modelList = thread.models.join(", ");
      execCells[i] = (
        <col role="button" focusable focusRing={s.usageFocusRing.focusRing} {...link} onPress={() => onSelectThread(thread.conversationId, thread.threadId)}>
          <text {...s.usageThreadLinkKind}>{executionLabel(thread)}</text>
          <text {...s.usageThreadLinkName}>{threadLabel(thread)}</text>
          <text {...s.usageThreadLinkId} title={thread.threadId}>
            {shortId(thread.threadId)}
          </text>
        </col>
      );
      modelCells[i] = <UsageCellText title={modelList}>{modelList}</UsageCellText>;
      callsCells[i] = <UsageCellText>{thread.calls}</UsageCellText>;
      tokensCells[i] = <UsageCellText>{formatTokens(thread.totalTokens)}</UsageCellText>;
      cacheCells[i] = <UsageCellText>{formatPercent(thread.cacheReadRate)}</UsageCellText>;
      costCells[i] = <UsageCellText>{formatCost(thread.totalCostUsd)}</UsageCellText>;
    }

    return [
      { head: t("app.usage.threads.columns.execution"), cells: execCells },
      { head: t("app.usage.threads.columns.model"), end: true, cells: modelCells },
      { head: t("app.usage.threads.columns.calls"), end: true, cells: callsCells },
      { head: t("app.usage.threads.columns.tokens"), end: true, cells: tokensCells },
      { head: t("app.usage.threads.columns.cache"), end: true, cells: cacheCells },
      { head: t("app.usage.threads.columns.cost"), end: true, cells: costCells },
    ];
  }, [link, onSelectThread, s, t, visible]);

  const measureKey = `${locale}|${sliceIdFor(visible)}`;

  return (
    <UsagePanel title={t("app.usage.threads.title")}>
      <UsageTable
        measureKey={measureKey}
        rows={visible.length}
        rowContentH={rowContentH}
        columns={columns}
      />
      {visible.length < threads.length ? (
        <row {...s.usageTableMore}>
          <Button variant="ghost" size="sm" onPress={() => setVisibleLimit(threads.length)}>
            {`${t("settings.nav.more")} (${threads.length - visible.length})`}
          </Button>
        </row>
      ) : null}
    </UsagePanel>
  );
});
