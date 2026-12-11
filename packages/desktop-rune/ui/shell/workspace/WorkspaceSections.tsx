import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useT, useTPlural } from "@/shared/i18n";
import { useUiState } from "@/context/ui-state";
import { useConversationSchedules, type ScheduleEntry } from "@/global/schedule/use-conversation-schedules";
import { formatNextRun } from "@stella/contracts/schedule-format";
import { isEventIdle } from "@stella/contracts/schedule-triggers";
import { toolCallMinutes } from "@stella/contracts/long-tool-call";
import { matchesQuery } from "@/features/workspace-display/display-search-store";
import { sectionCollapseStore, useSectionCollapsed } from "@/shell/section-collapse-store";
import { activityExpansionStore, loadActivityExpansion } from "@/shell/activity-expansion-store";
import {
  activityRowKey,
  compareActivityRowsByLifecycleStart,
  deriveTopLevelActivityTasks,
  flattenActivityTasks,
  getActivityRowPause,
  isActivityRowWorking,
  getActivityRowSearchText,
  getActivityRowStatus,
  groupActivityTasks,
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
import { agentPauseKey, agentPauseLabel, type AgentPause } from "@stella/contracts/agent-pause";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { Icon, Icons } from "../../kit";
import { look, mixOklch, useTokens } from "../../theme";
import { ActivityTaskLabel, AgentAssistantUpdates, CompactChildState, TaskStatusIcon, stripLook, useActivityScale, useActivityText } from "./activity-rows";
import { currentStepText, plainLine, type TaskStep } from "@stella/contracts/backend/activity";
import { OpenAction, Reveal, StepChecklist, useActivity, useRowControls } from "./ActivityParts";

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

/** Lossless equality across every field of TaskItem so unchanged rows keep their exact object identity. */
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
    a.helpersWorking === b.helpersWorking &&
    sameOptionalArray(a.assistantMessages, b.assistantMessages) &&
    sameShallowObject(a.paused, b.paused) &&
    sameShallowObject(a.longCall, b.longCall) &&
    sameShallowObject(a.modelConfigSnapshot, b.modelConfigSnapshot));

/** Reconciles `buildActivityTasks` output so unchanged tasks retain their previous reference. */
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

const taskSourceLabel = (task: TaskItem): string | undefined => (task.source === "claude-native" ? "Claude · read-only" : undefined);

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
  metaText,
  childContent,
  compactChildren,
  compactFailurePriority = false,
  isTopLevel,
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
  metaText?: string;
  childContent?: ReactNode;
  compactChildren?: readonly ActivityRow[];
  compactFailurePriority?: boolean;
  isTopLevel: boolean;
  /** The task's step checklist, when it keeps one. */
  steps?: readonly TaskStep[];
  nestedListProps?: {
    isTaskExpanded: (task: TaskItem) => boolean;
    isCompactTaskExpanded: (task: TaskItem) => boolean;
    agentFiles: ReadonlyMap<string, ConversationFileEntry[]>;
    allSteps?: Readonly<Record<string, readonly TaskStep[]>>;
  };
}) {
  const effectiveTask = useMemo(
    () => (statusOverride && statusOverride !== task.status ? { ...task, status: statusOverride } : task),
    [statusOverride, task],
  );
  const tPlural = useTPlural();
  const t = useTokens();
  const l = stripLook(t);
  const s = useActivityScale();
  const text = useActivityText();
  // The detail under a row starts where its title does.
  const indent = s.iconBox + s.rowGap - 3;
  const windowFocused = useWindowFocus();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const label = effectiveTask.description.trim();
  const sourceLabel = taskSourceLabel(effectiveTask);
  const hasSubagents = Boolean(compactChildren);
  const paused = effectiveTask.status === "running" && Boolean(effectiveTask.paused);
  const waiting = !paused && Boolean(effectiveTask.waitingFor);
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
  const hasSteps = Boolean(steps && steps.length > 0) && !compactChildren;
  const hasNestedChildren = Boolean(childContent) || Boolean(compactChildren && compactChildren.length > 0 && nestedListProps);
  const hasDetail = hasNestedChildren || Boolean(parentDetail) || hasAgentUpdates || hasFiles || hasSteps;
  const detailOpen = expanded && hasDetail;
  // Folded, one line under its title: the step it's on, else the newest thing it said; open, the
  // detail shows it instead.
  const foldedLine =
    effectiveTask.status !== "running"
      ? undefined
      : hasSteps
        ? currentStepText(steps)
        : hasAgentUpdates
          ? plainLine(agentUpdates[agentUpdates.length - 1]!) || undefined
          : undefined;
  const toggleText = text.label;
  const title =
    paused && effectiveTask.paused ? `${label} — ${agentPauseLabel(effectiveTask.paused)}` : waiting && effectiveTask.statusText ? `${label} — ${effectiveTask.statusText}` : effectiveTask.longCall && metaText ? `${label} — ${metaText}` : label;
  const dimCompact = effectiveTask.status === "completed" || effectiveTask.status === "canceled";
  // Lit by the pointer, or by focus only when it's visible (the keyboard's).
  const lit = hovered || focused;
  const keyboardFocus = useCallback((on: boolean, visible: boolean) => setFocused(on && visible), []);
  const toggle = useCallback(() => onToggle(effectiveTask.id, !expanded), [effectiveTask.id, expanded, onToggle]);
  const open = useCallback(() => onSelect(effectiveTask), [effectiveTask, onSelect]);
  const openLabel = effectiveTask.source === "claude-native" ? "Open Claude conversation" : "Open task";
  const titleLineH = Math.round(s.title * 1.4);
  const controls = useRowControls({
    title: label || "Activity",
    lit,
    expandable: hasDetail,
    expanded,
    onToggle: toggle,
    onFocus: keyboardFocus,
    top: Math.max(0, Math.round(s.rowPy - 1 + titleLineH / 2 - s.chevron / 2)),
  });
  const head = (
    <>
      <TaskStatusIcon status={effectiveTask.status} waiting={waiting} paused={paused} />
      <ActivityTaskLabel task={effectiveTask} text={label} isTopLevel={isTopLevel} color={lit ? t.c.textStrong : t.c.textBase} />
      {sourceLabel ? (
        // One-line text always shrinks with its row; the box holds its width so the title gives way.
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
          label={label || "Activity"}
          expanded={hasDetail ? expanded : undefined}
          grow={1}
          minW={0}
          py={s.rowPy - 1}
          pl={s.rowPx}
          pr={controls.room}
          radius={s.radius - 2}
          focusRing={{ width: 0, color: "transparent" }}
          onFocus={keyboardFocus}
          // With detail, the row unfolds it in place; without, it opens the task.
          onPress={hasDetail ? toggle : open}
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
              {foldedLine ? (
                <Reveal open={!detailOpen}>
                  <text {...text.meta} color={t.c.textWeak} pl={indent} nowrap truncate minW={0}>
                    {foldedLine}
                  </text>
                </Reveal>
              ) : null}
            </col>
          )}
        </row>
        {controls.node}
      </row>
      <Reveal open={detailOpen}>
        <col gap={4} pt={4} pl={indent} minW={0}>
          {parentDetail ? (
            <text {...text.meta} color={t.c.textWeak} maxLines={2} truncate>
              {parentDetail}
            </text>
          ) : null}
          {hasSteps && steps ? <StepChecklist steps={steps} /> : null}
          {(hasAgentUpdates && !hasSteps) || hasFiles ? (
            <col gap={4} minW={0}>
              {hasAgentUpdates && !hasSteps ? <AgentAssistantUpdates messages={agentUpdates} max={AGENT_UPDATE_CAP} /> : null}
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
                {...(nestedListProps.allSteps ? { steps: nestedListProps.allSteps } : {})}
              />
            </col>
          ) : null}
          <OpenAction label={openLabel} onPress={open} />
        </col>
      </Reveal>
    </col>
  );
});

const TasksList = memo(function TasksList({
  rows,
  isTaskExpanded,
  isCompactTaskExpanded,
  onToggleTask,
  onSelectTask,
  agentFiles,
  onOpenFile,
  nested = false,
  steps,
}: {
  rows: ReadonlyArray<ActivityRow>;
  isTaskExpanded: (task: TaskItem) => boolean;
  isCompactTaskExpanded: (task: TaskItem) => boolean;
  onToggleTask: (taskId: string, nextExpanded: boolean) => void;
  onSelectTask: (task: TaskItem) => void;
  agentFiles: ReadonlyMap<string, ConversationFileEntry[]>;
  onOpenFile: (entry: ConversationFileEntry) => void;
  nested?: boolean;
  steps?: Readonly<Record<string, readonly TaskStep[]>>;
}) {
  const t = useT();
  const s = useActivityScale();
  const nestedListProps = useMemo(
    () => ({ isTaskExpanded, isCompactTaskExpanded, agentFiles, allSteps: steps }),
    [isTaskExpanded, isCompactTaskExpanded, agentFiles, steps],
  );
  return (
    <col role="list" gap={2} mt={nested ? 6 : 0} pl={nested ? s.iconBox + s.rowGap - 3 : 0} layout={0.32}>
      {rows.map((row) =>
        row.kind === "task" ? (
          <TaskRow
            key={activityRowKey(row)}
            task={row.task}
            expanded={isTaskExpanded(row.task)}
            onToggle={onToggleTask}
            onSelect={onSelectTask}
            files={agentFiles.get(row.task.id) ?? EMPTY_FILES}
            onOpenFile={onOpenFile}
            isTopLevel={!nested}
            {...(steps?.[row.task.id] ? { steps: steps[row.task.id] } : {})}
            metaText={
              row.task.waitingFor && !getActivityRowPause(row)
                ? t("app.chat.activityPill.statusWaiting")
                : row.task.longCall && !getActivityRowPause(row)
                  ? t("app.chat.activityPill.longCall", { minutes: toolCallMinutes(row.task.longCall) })
                  : undefined
            }
          />
        ) : (
          <TaskRow
            key={activityRowKey(row)}
            task={row.hierarchy.owner}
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

/** desktop-ui's `CloudBrowserNeedsYouList`: sign-ins a cloud browser waits on, each opening its takeover. */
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

/** Rows fade at each edge as they run past it, so a long list reads as scrolling rather than cut off. */
const SECTIONS_FADE = { top: { size: 16, linear: true }, bottom: { size: 32, linear: true } };

/** The Progress popover's line while no task runs. */
export const NOTHING_IN_PROGRESS = "Nothing currently in progress";

/** desktop-ui's `WorkspaceSections`: sign-ins a cloud browser waits on, the tasks running now, matching files, and what's scheduled next. */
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
  /** `progress` (dock popovers, looks' task panels): only the running tasks, a few with their steps open. */
  focus?: "progress";
} = {}) {
  const t = useT();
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

  const { steps } = useActivity(conversationId, chat.conversation.tasks);
  const groupedRows = useMemo(() => groupActivityTasks(deriveTopLevelActivityTasks(allTasks)), [allTasks]);

  const runningRows = useMemo(() => {
    const ordered = groupedRows.filter((row) => getActivityRowStatus(row) === "running").sort(compareActivityRowsByLifecycleStart);
    return searching ? ordered.filter((row) => getActivityRowSearchText(row).toLowerCase().includes(normalizedQuery)) : ordered;
  }, [groupedRows, normalizedQuery, searching]);

  const pausedGroups = useMemo(() => {
    const groups = new Map<string, { pause: AgentPause; rows: ActivityRow[] }>();
    for (const row of runningRows) {
      const pause = getActivityRowPause(row);
      if (!pause) continue;
      const key = agentPauseKey(pause);
      const group = groups.get(key);
      if (group) group.rows.push(row);
      else groups.set(key, { pause, rows: [row] });
    }
    return [...groups.entries()].map(([key, group]) => ({ key, ...group }));
  }, [runningRows]);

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

  // A watch waiting on an event has no next time, so it is found by name but is not "up next".
  const filteredSchedules = useMemo(
    () => (query ? schedules.filter((entry) => matchesQuery(entry.name, query)) : schedules.filter((entry) => !isEventIdle(entry.nextRunAtMs))),
    [schedules, query],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const upNext = useMemo(() => (progressOnly ? [] : filteredSchedules.slice(0, caps.schedule)), [filteredSchedules, caps.schedule, progressOnly]);
  const scheduleClockActive = !searching && upNext.length > 0;
  const wasScheduleClockActiveRef = useRef(scheduleClockActive);

  // Ticks every 60s only while schedules are shown (syncing at once when they appear or the window
  // comes back); no timer otherwise.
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

  const visibleActivity = useMemo(() => {
    let room = quickSearch ? caps.activity : Number.POSITIVE_INFINITY;
    const take = (rows: readonly ActivityRow[]): ActivityRow[] => {
      const taken = rows.slice(0, Math.max(0, room));
      room -= taken.length;
      return taken;
    };
    const active = take(runningRows.filter((row) => !getActivityRowPause(row)));
    const paused = pausedGroups.map((group) => ({ ...group, rows: take(group.rows) })).filter((group) => group.rows.length > 0);
    return { active, paused };
  }, [caps.activity, pausedGroups, quickSearch, runningRows]);
  const visibleFiles = useMemo(() => filteredFiles.slice(0, caps.files), [caps.files, filteredFiles]);

  const hasActivity = visibleActivity.active.length > 0 || visibleActivity.paused.length > 0;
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

  // A row the user unfolded or folded stays as they left it. Otherwise every row opens folded (its one
  // line says what it's on), except in the Progress popover, which opens a few running tasks' steps.
  const workingCount = progressOnly ? runningRows.filter(isActivityRowWorking).length : 0;
  const stepsOpenByDefault = progressOnly && workingCount <= 3;
  const isRunningTaskExpanded = useCallback(
    (task: TaskItem): boolean => expandOverrides.get(task.id) ?? stepsOpenByDefault,
    [expandOverrides, stepsOpenByDefault],
  );

  if (!hasNeedsYou && !hasActivity && !hasFiles && !hasSchedule) return renderEmpty ? <>{renderEmpty()}</> : null;

  const list = (rows: readonly ActivityRow[]) => (
    <TasksList
      rows={rows}
      isTaskExpanded={isRunningTaskExpanded}
      isCompactTaskExpanded={isRunningTaskExpanded}
      onToggleTask={toggleTask}
      onSelectTask={handleSelectTask}
      agentFiles={agentFiles}
      onOpenFile={handleOpenFile}
      steps={steps}
    />
  );

  return (
    <>
      <col id="workspace-sections" maxH="100%" shrink minH={0} scrollY scrollFade={SECTIONS_FADE}>
        {hasNeedsYou ? (
          <WorkspaceSection title={t("cloudBrowser.needsYou.title")} sectionId="needs-you">
            <CloudBrowserNeedsYouList interactions={visibleBrowserInteractions} onNavigate={onNavigate} />
          </WorkspaceSection>
        ) : null}
        {hasActivity ? (
          <WorkspaceSection title="Activity" sectionId="activity" hideHeader>
            {visibleActivity.active.length > 0 ? list(visibleActivity.active) : null}
            {visibleActivity.paused.map((group, index) => (
              <col key={group.key} mt={index > 0 || visibleActivity.active.length > 0 ? 12 : 0}>
                <text {...text.label} color={tk.c.textWeak} mb={2} nowrap truncate>
                  {agentPauseLabel(group.pause)}
                </text>
                {list(group.rows)}
              </col>
            ))}
          </WorkspaceSection>
        ) : null}
        {hasFiles ? (
          <WorkspaceSection title="Files" sectionId="files">
            <col gap={2}>
              {visibleFiles.map((file) => (
                <FileRow key={file.path} file={file} onOpen={handleOpenFile} />
              ))}
            </col>
          </WorkspaceSection>
        ) : null}
        {hasSchedule ? (
          <WorkspaceSection title="Schedule" sectionId="schedule">
            <col gap={2}>
              {upNext.map((entry) => (
                <row key={`${entry.kind}:${entry.id}`} role="button" focusable label={entry.name.trim()} align="center" gap={s.rowGap - 2} minW={0} py={s.rowPy - 2} px={s.rowPx} mx={-s.rowPx} my={-1} radius={s.radius - 2} hoverFill={stripLook(tk).hover} motion={{ dur: 0.12 }} onPress={() => setOpenScheduleEntry(entry)} hoverGroup>
                  <text {...scheduleRowText} color={tk.c.textBase} hoverColor={tk.c.textStrong} grow={1} minW={0} nowrap truncate>
                    {entry.name.trim()}
                  </text>
                  <text {...look(s.meta, 500, { em: 0 })} color={tk.c.textWeak} shrink={false} nowrap>
                    {formatNextRun(entry.nextRunAtMs, nowMs)}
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