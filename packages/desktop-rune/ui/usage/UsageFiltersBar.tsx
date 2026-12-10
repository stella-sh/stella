import { Select } from "../kit";
import { useUsage, type UsageLayout } from "./usage.styles";
import { memo, useMemo } from "react";
import type { LocalModelUsageRecord } from "@stella/contracts/local-chat";
import { useT } from "@/shared/i18n";
import { executionLabel, type UsageRange } from "@/app/usage/usage-data";
import { threadLabel } from "@/app/usage/format";

const ALL = "__all__";
const RANGE_OPTIONS = [
  { value: "24h", labelKey: "app.usage.filters.range.24h" },
  { value: "7d", labelKey: "app.usage.filters.range.7d" },
  { value: "30d", labelKey: "app.usage.filters.range.30d" },
  { value: "all", labelKey: "app.usage.filters.range.all" },
] satisfies Array<{ value: UsageRange; labelKey: string }>;

export type UsageSearchPatch = {
  range?: UsageRange;
  conversation?: string | undefined;
  thread?: string | undefined;
  agent?: string | undefined;
  model?: string | undefined;
};

type UsageFiltersBarProps = {
  layout: UsageLayout;
  range: UsageRange;
  conversation?: string | undefined;
  thread?: string | undefined;
  agent?: string | undefined;
  model?: string | undefined;
  records: LocalModelUsageRecord[];
  onSearchChange: (patch: UsageSearchPatch) => void;
};

export const UsageFiltersBar = memo(function UsageFiltersBar({
  layout,
  range,
  conversation,
  thread,
  agent,
  model,
  records,
  onSearchChange,
}: UsageFiltersBarProps) {
  const s = useUsage();
  const t = useT();
  const indexed = useMemo(() => {
    const convById = new Map<string, string>();
    const agentSet = new Set<string>();
    const modelSet = new Set<string>();
    const threadToConversation = new Map<string, string>();
    const allThreads = new Map<string, LocalModelUsageRecord>();
    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      convById.set(record.conversationId, record.conversationTitle);
      agentSet.add(record.agentType);
      modelSet.add(record.model);
      if (!allThreads.has(record.threadId)) {
        allThreads.set(record.threadId, record);
        threadToConversation.set(record.threadId, record.conversationId);
      }
    }
    return {
      conversationOptions: [
        { value: ALL, label: t("app.usage.filters.allConversations") },
        ...[...convById.entries()]
          .sort((a, b) => a[1].localeCompare(b[1]))
          .map(([value, label]) => ({ value, label })),
      ],
      agentOptions: [
        { value: ALL, label: t("app.usage.filters.allAgentTypes") },
        ...[...agentSet].sort().map((value) => ({ value, label: value })),
      ],
      modelOptions: [
        { value: ALL, label: t("app.usage.filters.allModels") },
        ...[...modelSet].sort().map((value) => ({ value, label: value })),
      ],
      allThreads,
      threadToConversation,
    };
  }, [records, t]);

  const { conversationOptions, agentOptions, modelOptions, allThreads, threadToConversation } = indexed;

  const threadOptions = useMemo(() => {
    const options: Array<{ value: string; label: string }> = [
      { value: ALL, label: t("app.usage.filters.allThreads") },
    ];
    for (const record of allThreads.values()) {
      if (conversation && record.conversationId !== conversation) continue;
      options.push({
        value: record.threadId,
        label: t("app.usage.threadOption", { execution: executionLabel(record), thread: threadLabel(record) }),
      });
    }
    return options;
  }, [allThreads, conversation, t]);

  const cols = layout.narrow ? 1 : layout.wide ? 4 : 2;
  const selects = [
    <Select id="usage-filter-conversation" key="conversation" value={conversation ?? ALL} onValueChange={(value) => onSearchChange({ conversation: value === ALL ? undefined : value, thread: undefined })} options={conversationOptions} label={t("app.usage.filters.conversation")} hideLabel />,
    <Select
      id="usage-filter-thread"
      key="thread"
      hideLabel
      value={thread ?? ALL}
      onValueChange={(value) => {
        const convId = value === ALL ? undefined : threadToConversation.get(value);
        onSearchChange({ thread: value === ALL ? undefined : value, ...(convId ? { conversation: convId } : {}) });
      }}
      options={threadOptions}
      label={t("app.usage.filters.thread")}
    />,
    <Select id="usage-filter-agent" key="agent" value={agent ?? ALL} onValueChange={(value) => onSearchChange({ agent: value === ALL ? undefined : value })} options={agentOptions} label={t("app.usage.filters.agentType")} hideLabel />,
    <Select id="usage-filter-model" key="model" value={model ?? ALL} onValueChange={(value) => onSearchChange({ model: value === ALL ? undefined : value })} options={modelOptions} label={t("app.usage.filters.model")} hideLabel />,
  ];

  return (
    <col {...s.usageFiltersWrap} label={t("app.usage.filters.label")}>
      <row {...s.usageRangePicker} role="radiogroup" label={t("app.usage.filters.timeRange")}>
        {RANGE_OPTIONS.map((option) => {
          const active = range === option.value;
          return (
            <col key={option.value} {...s.usageRangeItem} hoverGroup focusable focusRing={s.usageFocusRing.focusRing} role="radio" checked={active} onPress={() => onSearchChange({ range: option.value })}>
              <text {...s.usageRangeText} {...(active ? s.usageRangeTextActive : null)}>{t(option.labelKey)}</text>
              <box {...s.usageRangeDot} opacity={active ? 1 : 0} scale={active ? 1 : 0} />
            </col>
          );
        })}
      </row>
      {records.length > 0 ? (
        <box {...s.usageFilters} columns={cols}>
          {selects.map((select, index) => (
            <col key={select.key ?? index} minW={0}>
              {select}
            </col>
          ))}
        </box>
      ) : null}
    </col>
  );
});
