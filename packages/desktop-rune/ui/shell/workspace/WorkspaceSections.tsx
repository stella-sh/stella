import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { translateNow, useI18n, useT, useTPlural } from "@/shared/i18n";
import { useUiState } from "@/context/ui-state";
import { useConversationSchedules, type ScheduleEntry } from "@/global/schedule/use-conversation-schedules";
import { isEventIdle } from "@stella/contracts/schedule-triggers";
import { toolCallMinutes } from "@stella/contracts/long-tool-call";
import { matchesQuery } from "@/features/workspace-display/display-search-store";
import { sectionCollapseStore, useSectionCollapsed } from "@/shell/section-collapse-store";
import { activityExpansionStore, loadActivityExpansion } from "@/shell/activity-expansion-store";
import {
  activityRowKey,
  activityRowTask,
  deriveTopLevelActivityTasks,
  flattenActivityTasks,
  getActivityRowSearchText,
  groupActivityTasks,
  groupedRunningRows,
  isActivityTaskWorking,
  getTaskAgentUpdates,
  summarizeCompactActivity,
  type ActivityRow,
  type TaskItem,
} from "@/features/chat/lib/event-transforms";
import { deriveConversationFiles, type ConversationFileEntry } from "@/features/workspace-display/derive-conversation-files";
import { agentFilesSignature, deriveAgentFilesMap, mergeAgentFileEvents } from "@/features/workspace-display/agent-files";
import { openConversationFocus } from "@/features/chat/services/conversation-focus-store";
import { useOpenConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { usePendingCloudBrowserInteractions } from "@/features/cloud/use-cloud-browser-interactions";
import { sidebarSections } from "@/features/workspace-display/sidebar-sections";
import { displayTabKindForPayload } from "@/features/workspace-display/payload-kind";
import { basenameOf } from "@/features/workspace-display/path-to-viewer";
import { ScheduleDetailsDialog } from "@/global/schedule/ScheduleDetailsDialog";
import type { ScheduleToolAffectedRef } from "@stella/contracts/scheduling";
import type { CloudBrowserInteractionSummary } from "@stella/contracts/cloud-browser";
import { useWindowFocus } from "@/shared/hooks/use-window-focus";
import { ACTIVITY_INDICATOR_MENU_MAX_ROWS } from "@stella/contracts/activity-indicator";
import type { TaskGroup } from "@stella/contracts/task-condition";
import { nextRunText } from "@/shell/sidebar-sections/schedule-labels";
import { StepChecklist } from "./StepChecklist";
import { activeHelper, taskConditionLine } from "./task-condition-text";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { Icon, Icons } from "../../kit";
import { look, mixOklch, useTokens } from "../../theme";
import { ActivityTaskLabel, AgentAssistantUpdates, CompactChildState, TaskStatusIcon, stripLook, useActivityScale, useActivityText } from "./activity-rows";
import type { ActivitySnapshot, TaskStep, TaskTrace } from "@stella/contracts/backend/activity";
import { OpenAction, Reveal, useActivity, useRowControls } from "./ActivityParts";
import { TaskInk } from "./TaskInk";

const EMPTY_SEARCHABLE_FILES: ReadonlyArray<{ entry: ConversationFileEntry; searchText: string }> = [];

const sameOptionalArray = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const sameShallowObject = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    const k = ak[i]!;
    if (!Object.is(ao[k], bo[k])) return false;
  }
  return true;
};

const sameTaskItem = (a: TaskItem, b: TaskItem): boolean =>
  a === b ||
  (a.id === b.id &&
    a.description === b.description &&
    a.agentType === b.agentType &&
    a.source === b.source &&
    a.status === b.status &&
    a.attemptGeneration === b.attemptGeneration &&
    a.runId === b.runId &&
    a.anchorTurnId === b.anchorTurnId &&
    a.parentAgentId === b.parentAgentId &&
    a.statusText === b.statusText &&
    a.reasoningText === b.reasoningText &&
    a.startedAtMs === b.startedAtMs &&
    a.completedAtMs === b.completedAtMs &&
    a.lastUpdatedAtMs === b.lastUpdatedAtMs &&
    a.outputPreview === b.outputPreview &&
    a.assistantMessagesUpdatedAtMs === b.assistantMessagesUpdatedAtMs &&
    a.assistantMessagesUpdatedSequence === b.assistantMessagesUpdatedSequence &&
    a.waitingFor === b.waitingFor &&
    a.waitingForHelpers === b.waitingForHelpers &&
    sameOptionalArray(a.wakers, b.wakers) &&
    sameShallowObject(a.need, b.need) &&
    sameShallowObject(a.helperAtWork, b.helperAtWork) &&
    JSON.stringify(a.condition) === JSON.stringify(b.condition) &&
    sameOptionalArray(a.assistantMessages, b.assistantMessages) &&
    sameShallowObject(a.paused, b.paused) &&
    sameShallowObject(a.longCall, b.longCall) &&
    sameShallowObject(a.modelConfigSnapshot, b.modelConfigSnapshot));

function useStableTasks(rawTasks: readonly TaskItem[]): readonly TaskItem[] {
  const prevRef = useRef<{ list: readonly TaskItem[]; byId: Map<string, TaskItem> }>({
    list: [],
    byId: new Map(),
  });
  return useMemo(() => {
    const prev = prevRef.current;
    if (prev.list === rawTasks) return rawTasks;
    let allSame = prev.list.length === rawTasks.length;
    const nextList = new Array<TaskItem>(rawTasks.length);
    const nextById = new Map<string, TaskItem>();
    for (let i = 0; i < rawTasks.length; i += 1) {
      const incoming = rawTasks[i]!;
      const existing = prev.byId.get(incoming.id);
      const chosen = existing && sameTaskItem(existing, incoming) ? existing : incoming;
      nextList[i] = chosen;
      nextById.set(chosen.id, chosen);
      if (allSame && prev.list[i] !== chosen) allSame = false;
    }
    if (allSame) return prev.list;
    prevRef.current = { list: nextList, byId: nextById };
    return nextList;
  }, [rawTasks]);
}

const SECTION_CAPS = {
  strip: { activity: 8, files: 5, schedule: 4 },
  overview: { activity: ACTIVITY_INDICATOR_MENU_MAX_ROWS, files: 6, schedule: 6 },
} as const;
const SEARCH_CAPS = { activity: 40, files: 40, schedule: 30 };
const QUICK_SEARCH_CAPS = { activity: 8, files: 8, schedule: 4 };
const EMPTY_FILES: ReadonlyArray<ConversationFileEntry> = [];
const EMPTY_UPDATES: ReadonlyArray<string> = [];
const AGENT_UPDATE_CAP = 1;
const FILE_CHIP_PREVIEW = 2;
const ROW_ENTER = { opacity: 0, dur: 0.32 } as const;
const ROW_EXIT = { opacity: 0, dur: 0.14 } as const;

function WorkspaceSection({ title, sectionId, hideHeader = false, children }: { title: string; sectionId: string; hideHeader?: boolean; children?: ReactNode }) {
  const t = useTokens();
  const l = stripLook(t);
  const s = useActivityScale();
  const collapsed = useSectionCollapsed(sectionId);
  const sectionCollapsed = hideHeader ? false : collapsed;
  return (
    <col shrink={false} pt={s.pad.top - 2} px={s.pad.x - 2} pb={s.pad.bottom - 2} layout={0.18}>
      {!hideHeader ? (
        <row minH={18} mb={6} align="center">
          <box role="button" focusable label={title} expanded={!sectionCollapsed} grow={1} minW={0} py={s.rowPy - 3} px={s.rowPx} mx={-s.rowPx} radius={s.radius - 2} hoverFill={l.hover} motion={{ dur: 0.12 }} onPress={() => sectionCollapseStore.toggle(sectionId)}>
            <text {...look(s.title, 500, { em: 0 })} color={t.c.textStrong}>
              {title}
            </text>
          </box>
        </row>
      ) : null}
      <Reveal open={!sectionCollapsed}>
        <col gap={6} minW={0}>
          {children}
        </col>
      </Reveal>
    </col>
  );
}

const taskSourceLabel = (task: TaskItem): string | undefined => (task.source === "claude-native" ? translateNow("shell.workspace.claudeReadOnly") : undefined);

const FileRow = memo(function FileRow({ file, onOpen }: { file: ConversationFileEntry; onOpen: (file: ConversationFileEntry) => void }) {
  const t = useTokens();
  const l = stripLook(t);
  const s = useActivityScale();
  const rowText = useActivityText().row;
  return (
    <row role="button" focusable label={basenameOf(file.path)} title={file.path} align="center" gap={s.rowGap - 2} minW={0} py={s.rowPy - 2} px={s.rowPx} mx={-s.rowPx} my={-1} radius={s.radius - 2} hoverFill={l.hover} focusFill={l.hover} motion={{ dur: 0.12 }} onPress={() => onOpen(file)} hoverGroup>
      <DisplayTabIcon kind={displayTabKindForPayload(file.payload)} size={s.icon + 1} />
      <text {...rowText} features="'tnum' 1" color={t.c.textBase} hoverColor={t.c.textStrong} grow={1} minW={0} nowrap truncate>
        {basenameOf(file.path)}
      </text>
    </row>
  );
});

const TaskRow = memo(function TaskRow({
  task,
  statusOverride,
  expanded,
  onToggle,
  onSelect,
  files,
  onOpenFile,
  onAct,
  metaText,
  childContent,
  compactChildren,
  compactFailurePriority = false,
  isTopLevel,
  line,
  ink,
  steps,
  nestedListProps,
}: {
  task: TaskItem;
  statusOverride?: TaskItem["status"];
  expanded: boolean;
  onToggle: (taskId: string, nextExpanded: boolean) => void;
  onSelect: (task: TaskItem) => void;
  files: ReadonlyArray<ConversationFileEntry>;
  onOpenFile: (entry: ConversationFileEntry) => void;
  /** Takes the person to what the task needs from them. */
  onAct?: () => void;
  metaText?: string;
  childContent?: ReactNode;
  compactChildren?: readonly ActivityRow[];
  compactFailurePriority?: boolean;
  isTopLevel: boolean;
  /** What it needs, does or sleeps until. */
  line?: string;
  /** The trace of whoever is doing its work: itself, or the helper at it. */
  ink?: { trace: TaskTrace; id: string; startedAtMs: number };
  steps?: readonly TaskStep[];
  nestedListProps?: {
    isTaskExpanded: (task: TaskItem) => boolean;
    isCompactTaskExpanded: (task: TaskItem) => boolean;
    agentFiles: ReadonlyMap<string, ConversationFileEntry[]>;
    allSteps: ActivitySnapshot["steps"];
    allTrace?: Readonly<Record<string, TaskTrace>>;
  };
}) {
  const effectiveTask = useMemo(
    () => (statusOverride && statusOverride !== task.status ? { ...task, status: statusOverride } : task),
    [statusOverride, task],
  );
  const tPlural = useTPlural();
  const tr = useT();
  const t = useTokens();
  const l = stripLook(t);
  const s = useActivityScale();
  const text = useActivityText();
  const indent = s.iconBox + s.rowGap - 3;
  const windowFocused = useWindowFocus();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const label = effectiveTask.description.trim();
  const sourceLabel = taskSourceLabel(effectiveTask);
  const hasSubagents = Boolean(compactChildren);
  const group = effectiveTask.status === "running" ? effectiveTask.condition?.group ?? (isActivityTaskWorking(effectiveTask) ? "working" : "sleeping") : undefined;
  const still = group === "sleeping" || group === "needs-you";
  const agentUpdates = !hasSubagents && effectiveTask.status === "running" ? getTaskAgentUpdates(effectiveTask) : EMPTY_UPDATES;
  const [filesExpanded, setFilesExpanded] = useState(false);
  const hasAgentUpdates = agentUpdates.length > 0;
  const parentDetail = compactChildren
    ? effectiveTask.status === "running"
      ? effectiveTask.statusText?.trim() && effectiveTask.statusText.trim() !== effectiveTask.description.trim()
        ? effectiveTask.statusText.trim()
        : undefined
      : effectiveTask.outputPreview?.trim() || undefined
    : undefined;
  const hasFiles = files.length > 0;
  const previewFiles = files.slice(0, FILE_CHIP_PREVIEW);
  const extraFiles = files.slice(FILE_CHIP_PREVIEW);
  const compactTasks = useMemo(() => (compactChildren ? flattenActivityTasks(compactChildren) : undefined), [compactChildren]);
  const compactSummary = useMemo(() => (compactTasks ? summarizeCompactActivity(compactTasks) : undefined), [compactTasks]);
  const compactMotionActive = windowFocused && effectiveTask.status === "running" && (compactSummary?.runningCount ?? 0) > 0;
  const hasNestedChildren = Boolean(childContent) || Boolean(compactChildren && compactChildren.length > 0 && nestedListProps);
  const hasSteps = !!steps?.length && effectiveTask.status === "running";
  const hasDetail = hasSteps || hasNestedChildren || Boolean(parentDetail) || hasAgentUpdates || hasFiles;
  const detailOpen = expanded && hasDetail;
  const thread = group === "working" && ink && ink.trace.acts.length > 0 && !compactChildren ? ink : undefined;
  const threadW = Math.round(Math.min(112, Math.max(80, s.menu.w * 0.25)) / 4) * 4;
  const toggleText = text.label;
  const status = still ? line : effectiveTask.longCall ? metaText : undefined;
  const title = status ? tr("shell.workspace.taskTitleWithStatus", { label, status }) : label;
  const dimCompact = effectiveTask.status === "completed" || effectiveTask.status === "canceled";
  const lit = hovered || focused;
  const keyboardFocus = useCallback((on: boolean, visible: boolean) => setFocused(on && visible), []);
  const toggle = useCallback(() => onToggle(effectiveTask.id, !expanded), [effectiveTask.id, expanded, onToggle]);
  const open = useCallback(() => onSelect(effectiveTask), [effectiveTask, onSelect]);
  const openLabel = effectiveTask.source === "claude-native" ? tr("shell.workspace.openClaudeConversation") : tr("shell.workspace.openTask");
  const titleLineH = Math.round(s.title * 1.4);
  const controls = useRowControls({
    title: label || tr("shell.workspace.activity"),
    lit,
    expandable: hasDetail,
    expanded,
    onToggle: toggle,
    onFocus: keyboardFocus,
    top: Math.max(0, Math.round(s.rowPy - 1 + titleLineH / 2 - s.chevron / 2)),
  });
  const head = (
    <>
      <TaskStatusIcon status={effectiveTask.status} group={group} />
      <ActivityTaskLabel task={effectiveTask} text={label} isTopLevel={isTopLevel} color={lit ? t.c.textStrong : t.c.textBase} />
      {sourceLabel ? (
        <box>
          <text {...look(s.meta, 500, { em: 0 })} color={t.c.textWeak} nowrap>
            {sourceLabel}
          </text>
        </box>
      ) : null}
    </>
  );
  return (
    <col minW={0} title={title} enter={ROW_ENTER} exit={ROW_EXIT}>
      <row align="start" minW={0} mx={-s.rowPx} radius={s.radius - 2} fill={lit ? l.hover : undefined} motion={{ dur: 0.12 }} onHover={setHovered}>
        <row
          role="button"
          focusable
          label={label || tr("shell.workspace.activity")}
          expanded={hasDetail && !onAct ? expanded : undefined}
          grow={1}
          minW={0}
          py={s.rowPy - 1}
          pl={s.rowPx}
          pr={controls.room}
          radius={s.radius - 2}
          focusRing={{ width: 0, color: "transparent" }}
          onFocus={keyboardFocus}
          onPress={onAct ?? (hasDetail ? toggle : open)}
        >
          {compactSummary ? (
            <col grow={1} gap={5} minW={0}>
              <row align="center" gap={s.rowGap - 2} minW={0}>
                {head}
              </row>
              <CompactChildState
                summary={compactSummary}
                prioritizeFailure={compactFailurePriority && !expanded}
                startedAtMs={effectiveTask.startedAtMs}
                running={effectiveTask.status === "running"}
                pulse={compactMotionActive}
                dim={dimCompact}
              />
            </col>
          ) : (
            <col grow={1} gap={1} minW={0}>
              <row align="center" gap={s.rowGap - 2} minW={0}>
                {head}
                {metaText ? (
                  <box>
                    <text {...text.meta} color={t.c.textWeak} nowrap>
                      {metaText}
                    </text>
                  </box>
                ) : null}
              </row>
              {line ? (
                <Reveal open={!detailOpen || still}>
                  <text {...text.meta} color={group === "needs-you" ? t.c.textBase : t.c.textWeak} pl={indent} nowrap truncate minW={0}>
                    {line}
                  </text>
                </Reveal>
              ) : null}
            </col>
          )}
          {thread ? (
            <box selfAlign="center" pl={8}>
              <TaskInk trace={thread.trace} state="work" id={thread.id} startedAtMs={thread.startedAtMs} w={threadW} h={30} />
            </box>
          ) : null}
        </row>
        {controls.node}
      </row>
      <Reveal open={detailOpen}>
        <col gap={4} pt={4} pl={indent} minW={0}>
          {hasSteps ? <StepChecklist steps={steps} paused={still} /> : null}
          {parentDetail ? (
            <text {...text.meta} color={t.c.textWeak} maxLines={2} truncate>
              {parentDetail}
            </text>
          ) : null}
          {(!hasSteps && hasAgentUpdates) || hasFiles ? (
            <col gap={4} minW={0}>
              {!hasSteps && hasAgentUpdates ? <AgentAssistantUpdates messages={agentUpdates} max={AGENT_UPDATE_CAP} /> : null}
              {hasFiles ? (
                <col gap={2}>
                  {previewFiles.map((file) => (
                    <FileRow key={file.path} file={file} onOpen={onOpenFile} />
                  ))}
                </col>
              ) : null}
              {extraFiles.length > 0 ? (
                <row role="button" focusable expanded={filesExpanded} py={s.rowPy - 2} px={s.rowPx} mx={-s.rowPx} my={-4} radius={s.radius - 2} hoverFill={l.hover} motion={{ dur: 0.12 }} onPress={() => setFilesExpanded((value) => !value)} hoverGroup>
                  <text {...toggleText} color={t.c.textWeak} hoverColor={t.c.textStrong} nowrap truncate>
                    {tPlural("shell.workspace.moreFiles", extraFiles.length)}
                  </text>
                </row>
              ) : null}
              {extraFiles.length > 0 ? (
                <Reveal open={filesExpanded}>
                  <col gap={2} mt={-4}>
                    {extraFiles.map((file) => (
                      <FileRow key={file.path} file={file} onOpen={onOpenFile} />
                    ))}
                  </col>
                </Reveal>
              ) : null}
            </col>
          ) : null}
          {childContent ? (
            <col ml={-indent}>{childContent}</col>
          ) : compactChildren && nestedListProps ? (
            <col ml={-indent}>
              <TasksList
                rows={compactChildren}
                isTaskExpanded={nestedListProps.isTaskExpanded}
                isCompactTaskExpanded={nestedListProps.isCompactTaskExpanded}
                onToggleTask={onToggle}
                onSelectTask={onSelect}
                agentFiles={nestedListProps.agentFiles}
                onOpenFile={onOpenFile}
                nested
                steps={nestedListProps.allSteps}
                {...(nestedListProps.allTrace ? { trace: nestedListProps.allTrace } : {})}
              />
            </col>
          ) : null}
          <OpenAction label={openLabel} onPress={open} />
        </col>
      </Reveal>
    </col>
  );
});

type LabelRow = { kind: "label"; group: TaskGroup; text: string };

type RowActivity = { line?: string; ink?: { trace: TaskTrace; id: string; startedAtMs: number }; onAct?: () => void };

const TasksList = memo(function TasksList({
  rows,
  activityOf,
  isTaskExpanded,
  isCompactTaskExpanded,
  onToggleTask,
  onSelectTask,
  agentFiles,
  onOpenFile,
  nested = false,
  steps,
  trace,
}: {
  rows: ReadonlyArray<ActivityRow | LabelRow>;
  activityOf?: (task: TaskItem) => RowActivity;
  isTaskExpanded: (task: TaskItem) => boolean;
  isCompactTaskExpanded: (task: TaskItem) => boolean;
  onToggleTask: (taskId: string, nextExpanded: boolean) => void;
  onSelectTask: (task: TaskItem) => void;
  agentFiles: ReadonlyMap<string, ConversationFileEntry[]>;
  onOpenFile: (entry: ConversationFileEntry) => void;
  nested?: boolean;
  steps: ActivitySnapshot["steps"];
  trace?: Readonly<Record<string, TaskTrace>>;
}) {
  const t = useT();
  const tk = useTokens();
  const s = useActivityScale();
  const text = useActivityText();
  const nestedListProps = useMemo(
    () => ({ isTaskExpanded, isCompactTaskExpanded, agentFiles, allSteps: steps, allTrace: trace }),
    [isTaskExpanded, isCompactTaskExpanded, agentFiles, steps, trace],
  );
  return (
    <col role="list" gap={2} mt={nested ? 6 : 0} pl={nested ? s.iconBox + s.rowGap - 3 : 0} layout={0.32}>
      {rows.map((row, index) =>
        row.kind === "label" ? (
          <text key={`label:${row.group}`} {...text.label} color={tk.c.textWeak} mt={index > 0 ? 12 : 0} mb={2} nowrap truncate enter={ROW_ENTER} exit={ROW_EXIT}>
            {row.text}
          </text>
        ) : row.kind === "task" ? (
          <TaskRow
            key={activityRowKey(row)}
            task={row.task}
            steps={steps[row.task.id]?.steps}
            expanded={isTaskExpanded(row.task)}
            onToggle={onToggleTask}
            onSelect={onSelectTask}
            files={agentFiles.get(row.task.id) ?? EMPTY_FILES}
            onOpenFile={onOpenFile}
            isTopLevel={!nested}
            {...activityOf?.(row.task)}
            metaText={
              row.task.longCall && isActivityTaskWorking(row.task)
                ? t("app.chat.activityPill.longCall", { minutes: toolCallMinutes(row.task.longCall) })
                : undefined
            }
          />
        ) : (
          <TaskRow
            key={activityRowKey(row)}
            task={row.hierarchy.owner}
            steps={steps[row.hierarchy.owner.id]?.steps}
            statusOverride={row.hierarchy.status}
            expanded={isCompactTaskExpanded(row.hierarchy.owner)}
            onToggle={onToggleTask}
            onSelect={onSelectTask}
            files={agentFiles.get(row.hierarchy.owner.id) ?? EMPTY_FILES}
            onOpenFile={onOpenFile}
            isTopLevel={!nested}
            compactChildren={row.hierarchy.children}
            compactFailurePriority={row.hierarchy.owner.status === "running"}
            nestedListProps={nestedListProps}
          />
        ),
      )}
    </col>
  );
});

const CloudBrowserNeedsYouList = memo(function CloudBrowserNeedsYouList({ interactions, onNavigate }: { interactions: readonly CloudBrowserInteractionSummary[]; onNavigate?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const s = useActivityScale();
  const accent = (pct: number) => mixOklch(tk.c.accent, pct, "transparent");
  return (
    <col role="list" label={t("cloudBrowser.needsYou.title")} gap={5}>
      {interactions.map((interaction) => {
        const origin = interaction.displayOrigin;
        return (
          <row
            key={interaction.interactionId}
            role="button" focusable
            label={origin}
            align="center"
            gap={s.rowGap - 1}
            minW={0}
            py={s.rowPy + 1}
            px={s.rowPx + 2}
            radius={s.radius + 2}
            border={mixOklch(tk.c.accent, 12, tk.c.borderWeak)}
            hoverBorder={mixOklch(tk.c.accent, 24, tk.c.borderWeak)}
            fill={accent(5)}
            hoverFill={accent(9)}
            focusFill={accent(9)}
            onPress={() => {
              sidebarSections.openLocation("takeover", interaction.interactionId);
              onNavigate?.();
            }}
          >
            <box w={s.iconBox + 10} h={s.iconBox + 10} radius={s.radius} center fill={accent(10)} shrink={false}>
              <Icon icon={Icons.stella.Lock} size={s.icon} color={tk.c.textBase} />
            </box>
            <col grow={1} minW={0}>
              <text {...look(s.title - 1, 500)} color={tk.c.textStrong} nowrap truncate>
                {origin}
              </text>
              <text {...look(s.meta, 400)} color={tk.c.textWeak} nowrap truncate>
                {interaction.kind === "device_code" ? t("cloudBrowser.needsYou.deviceCode", { origin }) : t("cloudBrowser.needsYou.signIn", { origin })}
              </text>
            </col>
            <text {...look(s.meta, 500)} color={tk.c.textWeak} shrink={false}>
              {t("cloudBrowser.needsYou.open")}
            </text>
          </row>
        );
      })}
    </col>
  );
});

const scheduleEntryToAffectedRef = (entry: ScheduleEntry, conversationId: string): ScheduleToolAffectedRef => ({
  kind: entry.kind,
  id: entry.id,
  conversationId,
  name: entry.name,
  enabled: entry.enabled,
  nextRunAtMs: entry.nextRunAtMs,
});

const SECTIONS_FADE = { top: { size: 16, linear: true }, bottom: { size: 32, linear: true } };

export const WorkspaceSections = memo(function WorkspaceSections({
  query = "",
  variant = "strip",
  searchMode = "complete",
  renderEmpty,
  onNavigate,
  focus,
}: {
  query?: string;
  variant?: "strip" | "overview";
  searchMode?: "complete" | "quick";
  renderEmpty?: () => ReactNode;
  onNavigate?: () => void;
  focus?: "progress";
} = {}) {
  const t = useT();
  const i18n = useI18n();
  const tk = useTokens();
  const s = useActivityScale();
  const text = useActivityText();
  const scheduleRowText = text.row;
  const chat = useChatRuntime();
  const { state } = useUiState();

  const conversationId = state.conversationId;
  const activity = chat.conversation.activity;
  const allTasks = useStableTasks(chat.conversation.tasks);
  const filesFeed = chat.conversation.files;
  const pendingBrowserInteractions = usePendingCloudBrowserInteractions();
  const { hasOlder: activityHasOlder, isLoadingOlder: activityIsLoadingOlder, loadOlder: loadOlderActivity } = activity;
  const { hasOlder: filesHaveOlder, isLoadingOlder: filesAreLoadingOlder, loadOlder: loadOlderFiles } = filesFeed;
  const schedules = useConversationSchedules(conversationId);
  const progressOnly = focus === "progress";

  const normalizedQuery = query.trim().toLowerCase();
  const searching = normalizedQuery.length > 0;
  const quickSearch = searching && searchMode === "quick";
  const visibleBrowserInteractions = useMemo(
    () => pendingBrowserInteractions.filter((interaction) => !searching || `${interaction.displayTitle ?? ""} ${interaction.displayOrigin}`.toLowerCase().includes(normalizedQuery)),
    [normalizedQuery, pendingBrowserInteractions, searching],
  );
  const caps = searching ? (quickSearch ? QUICK_SEARCH_CAPS : SEARCH_CAPS) : SECTION_CAPS[variant];

  useEffect(() => {
    if (!searching || quickSearch) return;
    if (activityHasOlder && !activityIsLoadingOlder) loadOlderActivity();
  }, [searching, quickSearch, activityHasOlder, activityIsLoadingOlder, loadOlderActivity]);

  useEffect(() => {
    if (!searching || quickSearch) return;
    if (filesHaveOlder && !filesAreLoadingOlder) loadOlderFiles();
  }, [searching, quickSearch, filesHaveOlder, filesAreLoadingOlder, loadOlderFiles]);

  const [openScheduleEntry, setOpenScheduleEntry] = useState<ScheduleEntry | null>(null);
  const [storedExpansion, setStoredExpansion] = useState(() => loadActivityExpansion(conversationId));
  let expansion = storedExpansion;
  if (storedExpansion.conversationId !== conversationId) {
    expansion = loadActivityExpansion(conversationId);
    setStoredExpansion(expansion);
  }
  const { overrides: expandOverrides } = expansion;
  const toggleTask = useCallback((taskId: string, nextExpanded: boolean) => {
    setStoredExpansion((prev) => {
      const overrides = new Map(prev.overrides);
      overrides.set(taskId, nextExpanded);
      return { ...prev, overrides };
    });
  }, []);

  const tasksLoaded = chat.conversation.tasksLoaded;
  useEffect(() => {
    if (!expansion.conversationId || !tasksLoaded) return;
    activityExpansionStore.save(expansion.conversationId, {
      seenTaskIds: [],
      taskOverrides: Object.fromEntries(expansion.overrides),
    });
  }, [expansion, tasksLoaded]);

  const { trace, steps } = useActivity(conversationId, chat.conversation.tasks);
  const topLevelTasks = useStableTasks(useMemo(() => deriveTopLevelActivityTasks(allTasks), [allTasks]));
  const tasksById = useMemo(() => new Map(allTasks.map((task) => [task.id, task])), [allTasks]);

  const runningGroups = useMemo(
    () => groupedRunningRows(groupActivityTasks(topLevelTasks).filter((row) => !searching || getActivityRowSearchText(row).toLowerCase().includes(normalizedQuery))),
    [topLevelTasks, normalizedQuery, searching],
  );
  const runningRows = useMemo(() => runningGroups.flatMap((group) => group.rows), [runningGroups]);

  const agentFileEvents = useMemo(() => mergeAgentFileEvents(activity.activities, filesFeed.files), [activity.activities, filesFeed.files]);
  const agentFilesCacheRef = useRef<{ signature: string; result: Map<string, ConversationFileEntry[]> } | null>(null);
  const agentFiles = useMemo(() => {
    const signature = agentFilesSignature(agentFileEvents);
    const cached = agentFilesCacheRef.current;
    if (cached && cached.signature === signature) return cached.result;
    const result = deriveAgentFilesMap(agentFileEvents);
    agentFilesCacheRef.current = { signature, result };
    return result;
  }, [agentFileEvents]);

  const searchableFiles = useMemo(
    () => (searching ? deriveConversationFiles(agentFileEvents).map((entry) => ({ entry, searchText: entry.path.toLowerCase() })) : EMPTY_SEARCHABLE_FILES),
    [agentFileEvents, searching],
  );
  const filteredFiles = useMemo(() => {
    if (!searching) return EMPTY_FILES;
    return searchableFiles.filter(({ searchText }) => searchText.includes(normalizedQuery)).map(({ entry }) => entry);
  }, [normalizedQuery, searchableFiles, searching]);

  const filteredSchedules = useMemo(
    () => (query ? schedules.filter((entry) => matchesQuery(entry.name, query)) : schedules.filter((entry) => !isEventIdle(entry.nextRunAtMs))),
    [schedules, query],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const upNext = useMemo(() => (progressOnly ? [] : filteredSchedules.slice(0, caps.schedule)), [filteredSchedules, caps.schedule, progressOnly]);
  const sleepsUntilTime = runningRows.some((row) => {
    const condition = activityRowTask(row).condition;
    return condition?.group === "sleeping" && condition.sleep.kind === "time";
  });
  const scheduleClockActive = sleepsUntilTime || (!searching && upNext.length > 0);
  const wasScheduleClockActiveRef = useRef(scheduleClockActive);

  useEffect(() => {
    const wasActive = wasScheduleClockActiveRef.current;
    wasScheduleClockActiveRef.current = scheduleClockActive;
    if (!scheduleClockActive) return;
    if (!wasActive) setNowMs(Date.now());
    const syncNow = () => {
      if (document.visibilityState === "hidden") return;
      setNowMs(Date.now());
    };
    const intervalId = window.setInterval(() => setNowMs(Date.now()), 60_000);
    window.addEventListener("focus", syncNow);
    document.addEventListener("visibilitychange", syncNow);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", syncNow);
      document.removeEventListener("visibilitychange", syncNow);
    };
  }, [scheduleClockActive]);

  const listed = useMemo(() => {
    let room = quickSearch ? caps.activity : Number.POSITIVE_INFINITY;
    const labels: Record<TaskGroup, string> = {
      "needs-you": t("cloudBrowser.needsYou.title"),
      working: t("shell.workspace.task.working"),
      sleeping: t("shell.workspace.task.sleeping"),
    };
    return runningGroups.flatMap(({ group, rows }, index): (ActivityRow | LabelRow)[] => {
      const taken = rows.slice(0, Math.max(0, room));
      room -= taken.length;
      // The moving rows at the top speak for themselves.
      const named = group !== "working" || index > 0;
      return taken.length === 0 ? [] : [...(named ? [{ kind: "label" as const, group, text: labels[group] }] : []), ...taken];
    });
  }, [caps.activity, quickSearch, runningGroups, t]);
  const visibleFiles = useMemo(() => filteredFiles.slice(0, caps.files), [caps.files, filteredFiles]);

  const hasActivity = listed.length > 0;
  const hasNeedsYou = !progressOnly && visibleBrowserInteractions.length > 0;
  const hasFiles = searching && visibleFiles.length > 0;
  const hasSchedule = upNext.length > 0;
  const handleScheduleDialogOpenChange = useCallback((next: boolean) => {
    if (!next) setOpenScheduleEntry(null);
  }, []);
  const dialogAffected = useMemo<ScheduleToolAffectedRef[]>(() => {
    if (!openScheduleEntry || !conversationId) return [];
    return [scheduleEntryToAffectedRef(openScheduleEntry, conversationId)];
  }, [conversationId, openScheduleEntry]);

  const openConversationFile = useOpenConversationFile(onNavigate);
  const handleOpenFile = useCallback((entry: ConversationFileEntry) => void openConversationFile(entry), [openConversationFile]);

  const handleSelectTask = useCallback(
    (task: TaskItem) => {
      if (!conversationId) return;
      openConversationFocus({ conversationId, root: { kind: "agent", threadId: task.id }, title: task.description.trim() || task.agentType || undefined });
      onNavigate?.();
    },
    [conversationId, onNavigate],
  );

  const isRunningTaskExpanded = useCallback(
    (task: TaskItem): boolean => expandOverrides.get(task.id) ?? (progressOnly && runningRows.length === 1 && !!steps[task.id]?.steps.length),
    [expandOverrides, progressOnly, runningRows.length, steps],
  );

  const activityOf = useCallback(
    (task: TaskItem): RowActivity => {
      const { condition } = task;
      const helper = activeHelper(condition, tasksById, trace);
      const line = taskConditionLine(task, helper, { steps, trace }, schedules, nowMs, i18n);
      const workerId = helper?.id ?? task.id;
      const inkTrace = trace[workerId];
      const need = condition?.group === "needs-you" ? condition.need : undefined;
      return {
        ...(line ? { line } : {}),
        ...(inkTrace ? { ink: { trace: inkTrace, id: workerId, startedAtMs: (helper?.task ?? task).startedAtMs } } : {}),
        ...(need && need.kind !== "sign-in" && onNavigate
          ? {
              onAct: () => {
                if (need.kind === "browser-sign-in") sidebarSections.openLocation("takeover", need.interactionId);
                // Its question is already on a card over the composer.
                onNavigate();
              },
            }
          : {}),
      };
    },
    [i18n, nowMs, onNavigate, schedules, steps, tasksById, trace],
  );

  if (!hasNeedsYou && !hasActivity && !hasFiles && !hasSchedule) return renderEmpty ? <>{renderEmpty()}</> : null;

  return (
    <>
      <col id="workspace-sections" maxH="100%" shrink minH={0} scrollY scrollFade={SECTIONS_FADE}>
        {hasNeedsYou ? (
          <WorkspaceSection title={t("cloudBrowser.needsYou.title")} sectionId="needs-you">
            <CloudBrowserNeedsYouList interactions={visibleBrowserInteractions} onNavigate={onNavigate} />
          </WorkspaceSection>
        ) : null}
        {hasActivity ? (
          <WorkspaceSection title={t("shell.workspace.activity")} sectionId="activity" hideHeader>
            <TasksList
              rows={listed}
              activityOf={activityOf}
              isTaskExpanded={isRunningTaskExpanded}
              isCompactTaskExpanded={isRunningTaskExpanded}
              onToggleTask={toggleTask}
              onSelectTask={handleSelectTask}
              agentFiles={agentFiles}
              onOpenFile={handleOpenFile}
              trace={trace}
              steps={steps}
            />
          </WorkspaceSection>
        ) : null}
        {hasFiles ? (
          <WorkspaceSection title={t("shell.workspace.files")} sectionId="files">
            <col gap={2}>
              {visibleFiles.map((file) => (
                <FileRow key={file.path} file={file} onOpen={handleOpenFile} />
              ))}
            </col>
          </WorkspaceSection>
        ) : null}
        {hasSchedule ? (
          <WorkspaceSection title={t("shell.workspace.schedule")} sectionId="schedule">
            <col gap={2}>
              {upNext.map((entry) => (
                <row key={`${entry.kind}:${entry.id}`} role="button" focusable label={entry.name.trim()} align="center" gap={s.rowGap - 2} minW={0} py={s.rowPy - 2} px={s.rowPx} mx={-s.rowPx} my={-1} radius={s.radius - 2} hoverFill={stripLook(tk).hover} motion={{ dur: 0.12 }} onPress={() => setOpenScheduleEntry(entry)} hoverGroup>
                  <text {...scheduleRowText} color={tk.c.textBase} hoverColor={tk.c.textStrong} grow={1} minW={0} nowrap truncate>
                    {entry.name.trim()}
                  </text>
                  <text {...look(s.meta, 500, { em: 0 })} color={tk.c.textWeak} shrink={false} nowrap>
                    {nextRunText(entry.nextRunAtMs, nowMs, i18n)}
                  </text>
                </row>
              ))}
            </col>
          </WorkspaceSection>
        ) : null}
      </col>
      {openScheduleEntry !== null ? <ScheduleDetailsDialog open onOpenChange={handleScheduleDialogOpenChange} affected={dialogAffected} /> : null}
    </>
  );
});