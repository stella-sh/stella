import { memo, startTransition, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useT, translateNow } from "@/shared/i18n";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { flattenActivityTasks, getActivityRowSearchText, groupActivityTasks, summarizeCompactActivity, type TaskItem } from "@/features/chat/lib/event-transforms";
import { displaySearchStore, useDisplaySearchFocusRequest, useDisplaySearchOpen, useDisplaySearchQuery } from "@/features/workspace-display/display-search-store";
import { forgetArtifactFileEntry } from "@/features/workspace-display/files-index";
import { useWorkFileEntries, useWorkFileEntriesForSearch, type WorkFileEntry } from "@/features/workspace-display/work-files";
import { buildFileSearchIndex, searchFileIndex, type FileSearchIndex } from "@/features/workspace-display/file-search";
import { importLocalMedia, isSupportedMediaFile } from "@/features/workspace-display/media-files";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { openConversationFocus } from "@/features/chat/services/conversation-focus-store";
import { useActiveSidebarSection } from "@/features/workspace-display/sidebar-sections";
import { useDisplayPanelOpen } from "@/features/workspace-display/tab-store";
import { notifyMediaGenerationError } from "@/global/billing/paid-media-tier-toast";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { removeCanvasHtmlItem } from "@/shell/display/canvas-tab/canvas-items";
import { removeGeneratedMediaItem } from "@/shell/display/payload-to-tab-spec";
import { bucketByRecency } from "@/shared/lib/recency-buckets";
import { fileMenu } from "@/platform/context-menu";
import { contextMenu } from "../../chat/context-menu";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { fileFromPath } from "../../chat/attach-paths";
import { EmptyState, Icon, Icons } from "../../kit";
import { useDismissLayer } from "../../kit/dismiss-layer";
import { derive, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { AgentLifecycleStatusIcon, CompactChildState } from "../workspace/activity-rows";

export const WORK_PAGE_SIZE = 50;
export const WORK_PAGE_END_THRESHOLD_PX = 160;
const SEARCH_INPUT_ID = "files-list-search-input";

type WorkEntry = WorkFileEntry;

type ActivityHierarchy = Extract<ReturnType<typeof groupActivityTasks>[number], { kind: "hierarchy" }>["hierarchy"];

type WorkItem =
  | { kind: "agent"; id: string; timestamp: number; task: TaskItem }
  | { kind: "agentGroup"; id: string; timestamp: number; hierarchy: ActivityHierarchy }
  | { kind: "file"; id: string; timestamp: number; entry: WorkEntry };

type IndexedWorkItem = { item: WorkItem; searchLower: string };

const compareWorkItems = (a: WorkItem, b: WorkItem): number =>
  b.timestamp - a.timestamp || a.id.localeCompare(b.id);

const filesLook = (t: Tokens) =>
  derive(t, "files-section", (k) => ({
    rowHover: mixOklch(k.c.foreground, 5, "transparent"),
    actionHover: mixOklch(k.c.foreground, 10, "transparent"),
    dropBorder: mixOklch(k.c.primary, 60, "transparent"),
    dropFill: mixOklch(k.c.primary, 6, "transparent"),
  }));

const forgetEntry = (entry: WorkEntry) => {
  switch (entry.source) {
    case "canvas":
      if (entry.filePath) removeCanvasHtmlItem(entry.filePath);
      return;
    case "media":
      removeGeneratedMediaItem(entry.id);
      return;
    case "artifact":
      forgetArtifactFileEntry(entry.id);
  }
};

const taskTimestamp = (task: TaskItem) => task.lastUpdatedAtMs || task.completedAtMs || task.startedAtMs;

const RECENCY_LABELS: Record<string, string> = { today: "Today", yesterday: "Yesterday", thisWeek: "This week", thisMonth: "This month", older: "Older" };

/** While searching, results are grouped by how they match instead of by date. */
type SearchGroupId = "files" | "tasks" | "related";
const SEARCH_GROUP_LABELS: Record<SearchGroupId, string> = { files: "Files", tasks: "Tasks", related: "Related" };
type SearchResults = { items: readonly WorkItem[]; groupOf: ReadonlyMap<string, SearchGroupId> };

const groupConsecutive = (items: readonly WorkItem[], groupOf: ReadonlyMap<string, SearchGroupId>) => {
  const groups: { id: string; items: WorkItem[] }[] = [];
  for (const item of items) {
    const id = groupOf.get(item.id) ?? "files";
    const last = groups[groups.length - 1];
    if (last?.id === id) last.items.push(item);
    else groups.push({ id, items: [item] });
  }
  return groups;
};

const ROW_TEXT = look(fontSize.base, 400);
const META_TEXT = look(fontSize.xs, 400);

/** `.files-list__item`: a hover-filled row whose meta and trailing button show on hover or focus. */
const ItemRow = memo(function ItemRow({ title, label, onPress, onContextMenu, leading, text, meta, metaTitle, trailing, compact, children, nested = false }: { title: string; label: string; onPress: () => void; onContextMenu?: (at: { x: number; y: number }) => void; leading: ReactNode; text: string; meta: string; metaTitle?: string; trailing?: ReactNode; compact?: boolean; children?: ReactNode; nested?: boolean }) {
  const t = useTokens();
  const l = filesLook(t);
  return (
    <row role="listitem" align={compact ? "stretch" : "center"} gap={2} radius={radius.sm} hover={l.rowHover} hoverGroup ml={nested ? 22 : 0} onContextMenu={onContextMenu}>
      <col role="button" label={label} title={title} focusable grow={1} minW={0} gap={compact ? 5 : 0} h={compact ? undefined : 30} py={compact ? 6 : 0} px={6} justify="center" radius={radius.sm} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.sm }} onPress={onPress}>
        <row align="center" gap={8} minW={0}>
          {leading}
          <text {...ROW_TEXT} grow={1} minW={0} color={t.c.textStrong} nowrap truncate>
            {text}
          </text>
          {meta ? (
            <text {...META_TEXT} shrink={false} color={t.c.textBase} title={metaTitle} hoverOpacity={[0, 1]} motion={{ dur: 0.12 }}>
              {meta}
            </text>
          ) : null}
        </row>
        {children}
      </col>
      {trailing}
    </row>
  );
});

/** `.files-list__remove` / `.files-list__group-open`: a 20 px button shown while its row is hovered. */
const RowAction = memo(function RowAction({ label, icon, iconSize, strokeWidth, onPress }: { label: string; icon: (typeof Icons.stella)[keyof typeof Icons.stella]; iconSize: number; strokeWidth: number; onPress: () => void }) {
  const t = useTokens();
  const l = filesLook(t);
  return (
    <col justify="center" shrink={false} mr={4}>
      <box role="button" label={label} title={label} focusable w={20} h={20} center radius={radius.sm} hoverOpacity={[0, 1]} hover={l.actionHover} hoverColor={t.c.textStrong} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.sm }} onPress={onPress}>
        <Icon icon={icon} size={iconSize} strokeWidth={strokeWidth} color={t.c.textWeak} />
      </box>
    </col>
  );
});

const AgentThreadRow = memo(function AgentThreadRow({ task, conversationId, nested = false, onPick }: { task: TaskItem; conversationId: string | null; nested?: boolean; onPick?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const onPress = useCallback(() => {
    if (!conversationId) return;
    onPick?.();
    openConversationFocus({ conversationId, root: { kind: "agent", threadId: task.id }, title: task.description.trim() || t("shell.sidebar.taskSource") });
  }, [conversationId, onPick, t, task.description, task.id]);
  return (
    <ItemRow
      title={task.description}
      label={task.description}
      nested={nested}
      onPress={onPress}
      leading={<AgentLifecycleStatusIcon status={task.status} size={17} strokeWidth={1.75} color={tk.c.textWeak} />}
      text={task.description}
      meta={task.source === "claude-native" ? "Claude · read-only" : t("shell.sidebar.taskSource")}
    />
  );
});

const AgentGroupRow = memo(function AgentGroupRow({ id, hierarchy, conversationId, expanded, onToggleId, onPick }: { id: string; hierarchy: ActivityHierarchy; conversationId: string | null; expanded: boolean; onToggleId: (id: string) => void; onPick?: () => void }) {
  const tk = useTokens();
  const owner = hierarchy.owner;
  const descendants = useMemo(() => flattenActivityTasks(hierarchy.children), [hierarchy.children]);
  const summary = useMemo(() => summarizeCompactActivity(descendants), [descendants]);
  const label = owner.description.trim() || owner.agentType || "Agent";
  const onToggle = useCallback(() => onToggleId(id), [id, onToggleId]);
  const onFocusTask = useCallback(() => {
    if (!conversationId) return;
    onPick?.();
    openConversationFocus({ conversationId, root: { kind: "agent", threadId: owner.id }, title: label });
  }, [conversationId, label, onPick, owner.id]);
  return (
    <>
      <ItemRow
        title={label}
        label={label}
        compact
        onPress={onToggle}
        leading={
          <>
            <box shrink={false} rotate={expanded ? Math.PI / 2 : 0} motion={{ dur: 0.12 }}>
              <Icon icon={Icons.stella.ChevronRight} size={14} strokeWidth={2} color={tk.c.textBase} />
            </box>
            <AgentLifecycleStatusIcon status={owner.status} size={17} strokeWidth={1.75} color={tk.c.textWeak} />
          </>
        }
        text={label}
        meta=""
        trailing={
          <RowAction
            label="Focus on this task"
            icon={Icons.stella.Eye}
            iconSize={13}
            strokeWidth={2}
            onPress={onFocusTask}
          />
        }
      >
        <CompactChildState summary={summary} prioritizeFailure={owner.status === "running" && !expanded} startedAtMs={owner.startedAtMs} running={owner.status === "running"} indent={22} />
      </ItemRow>
      {expanded ? descendants.map((child) => <AgentThreadRow key={`agent:${child.id}`} task={child} conversationId={conversationId} nested onPick={onPick} />) : null}
    </>
  );
});

const FileItemRow = memo(function FileItemRow({ entry, onPick }: { entry: WorkEntry; onPick?: () => void }) {
  const tk = useTokens();
  const open = useCallback(() => {
    onPick?.();
    openDisplayPayloadTab(entry.payload);
  }, [entry.payload, onPick]);
  const drive = entry.source === "drive";
  const folder = drive ? entry.folder : "";
  const onRemove = useCallback(() => forgetEntry(entry), [entry]);
  const onContextMenu = useMemo(
    () =>
      contextMenu(async () => {
        const own = drive || !entry.filePath ? [[{ label: translateNow("contextMenu.open"), run: open }]] : await fileMenu(entry.filePath, { open, image: entry.kind === "image" })();
        return drive ? own : [...own, [{ label: translateNow("contextMenu.removeFromList"), run: onRemove }]];
      }),
    [drive, entry.filePath, entry.kind, onRemove, open],
  );
  return (
    <ItemRow
      title={entry.filePath ?? entry.title}
      label={entry.title}
      onPress={open}
      onContextMenu={onContextMenu}
      leading={<DisplayTabIcon kind={entry.kind} size={17} color={tk.c.textWeak} />}
      text={entry.title}
      meta={drive ? (folder ? `Drive · ${folder.split("/").pop()}` : "Drive") : "File"}
      metaTitle={drive ? `Stella Drive${folder ? ` / ${folder}` : ""}` : undefined}
      trailing={drive ? null : <RowAction label={`Remove ${entry.title}`} icon={Icons.stella.X} iconSize={12} strokeWidth={2.2} onPress={onRemove} />}
    />
  );
});

/** desktop-ui's `DropOverlay` (`--sidebar`): the dashed drop target over the list. */
const DropOverlay = memo(function DropOverlay({ visible }: { visible: boolean }) {
  const t = useT();
  const tk = useTokens();
  const l = filesLook(tk);
  if (!visible) return null;
  return (
    <col absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} raise={50} inert center border={l.dropBorder} borderWidth={2} borderDash={6} corners={[0, 0, 0, 32]} fill={l.dropFill} enter={{ opacity: 0, dur: 0.15 }} exit={{ opacity: 0, dur: 0.15 }}>
      <col align="center" gap={6} opacity={0.85}>
        <Icon icon={Icons.stella.Download} size={28} strokeWidth={1.5} color={tk.c.primary} />
        <text {...look(fontSize.base, 600, { em: -0.01 })} color={tk.c.primary}>
          {t("app.chat.dropOverlay.label")}
        </text>
      </col>
    </col>
  );
});

const EMPTY_TASKS: readonly TaskItem[] = [];

const preindexedFilesCache = new WeakMap<
  readonly WorkEntry[],
  { indexed: IndexedWorkItem[]; allItems: WorkItem[] }
>();

const getPreindexedFiles = (entries: readonly WorkEntry[]) => {
  const cached = preindexedFilesCache.get(entries);
  if (cached) return cached;
  const indexed = new Array<IndexedWorkItem>(entries.length);
  let alreadySorted = true;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const item: WorkItem = { kind: "file", id: `file:${entry.id}`, timestamp: entry.createdAt, entry };
    indexed[i] = {
      item,
      searchLower: `${entry.title} ${entry.filePath ?? ""}`.toLowerCase(),
    };
    if (alreadySorted && i > 0 && compareWorkItems(indexed[i - 1]!.item, item) > 0) {
      alreadySorted = false;
    }
  }
  if (!alreadySorted) {
    indexed.sort((a, b) => compareWorkItems(a.item, b.item));
  }
  const allItems = new Array<WorkItem>(indexed.length);
  for (let i = 0; i < indexed.length; i += 1) {
    allItems[i] = indexed[i]!.item;
  }
  const result = { indexed, allItems };
  preindexedFilesCache.set(entries, result);
  return result;
};

const usePreindexedFiles = (entries: readonly WorkEntry[]) =>
  useMemo(() => getPreindexedFiles(entries), [entries]);

const fileSearchIndexCache = new WeakMap<readonly IndexedWorkItem[], FileSearchIndex>();

/** The ranked-search index over a preindexed file list, built on its first search. */
const fileSearchIndexFor = (indexed: readonly IndexedWorkItem[]): FileSearchIndex => {
  const cached = fileSearchIndexCache.get(indexed);
  if (cached) return cached;
  const index = buildFileSearchIndex(
    indexed.map(({ item }) => {
      const entry = (item as Extract<WorkItem, { kind: "file" }>).entry;
      return { name: entry.title, path: entry.filePath, contentType: entry.source === "drive" ? entry.contentType : null, kind: entry.kind };
    }),
  );
  fileSearchIndexCache.set(indexed, index);
  return index;
};

const importDroppedMediaFiles = async (paths: string[]) => {
  const files = paths.map(fileFromPath);
  const supported = files.filter(isSupportedMediaFile);
  if (supported.length === 0) {
    notifyMediaGenerationError(new Error("Drop an image, video, or audio file."));
    return;
  }
  try {
    for (const file of supported) await importLocalMedia(file);
    if (supported.length < files.length) notifyMediaGenerationError(new Error("Some files were skipped because they are not media."));
  } catch (error) {
    notifyMediaGenerationError(error);
  }
};

type WorkListProps = { section?: "home" | "files" | string; idleContent?: ReactNode; embedded?: boolean; onPick?: () => void };

function WorkListBody({
  section,
  embedded,
  showSearch,
  idleContent,
  onPick,
  query,
  inputValue,
  setInputValue,
  searchOpen,
  searchingOlderActivity,
  conversationId,
  items,
  groupOf,
  resetKey,
}: {
  section: string;
  embedded: boolean;
  showSearch: boolean;
  idleContent: ReactNode;
  onPick?: () => void;
  query: string;
  inputValue: string;
  setInputValue?: (next: string) => void;
  searchOpen: boolean;
  searchingOlderActivity: boolean;
  conversationId: string | null;
  items: readonly WorkItem[];
  groupOf?: ReadonlyMap<string, SearchGroupId>;
  resetKey: string;
}) {
  const tk = useTokens();
  const [draggingMedia, setDraggingMedia] = useState(false);
  const [visibleItemCount, setVisibleItemCount] = useState(WORK_PAGE_SIZE);
  const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() => new Set());

  const toggleGroup = useCallback((id: string) => {
    setExpandedGroupIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    setExpandedGroupIds(new Set());
  }, [conversationId]);

  useEffect(() => {
    setVisibleItemCount(WORK_PAGE_SIZE);
  }, [resetKey]);

  const visibleItems = useMemo(() => items.slice(0, visibleItemCount), [items, visibleItemCount]);
  const hasOlderItems = visibleItemCount < items.length;
  const bucketNowMs = Math.floor(Date.now() / 60000) * 60000;
  const itemGroups = useMemo<{ id: string; items: WorkItem[] }[]>(
    () => (groupOf ? groupConsecutive(visibleItems, groupOf) : bucketByRecency(visibleItems, (item) => item.timestamp, bucketNowMs)),
    [bucketNowMs, groupOf, visibleItems],
  );

  const revealOlderItems = useCallback(() => {
    startTransition(() => setVisibleItemCount((current) => Math.min(items.length, current + WORK_PAGE_SIZE)));
  }, [items.length]);

  const onScroll = useCallback(
    (pos: { y: number; maxY: number }) => {
      if (hasOlderItems && pos.maxY - pos.y <= WORK_PAGE_END_THRESHOLD_PX) revealOlderItems();
    },
    [hasOlderItems, revealOlderItems],
  );

  const embeddedSearch = embedded && showSearch;
  const dismissLayer = useDismissLayer();

  return (
    <col
      id={embedded ? "new-tab-files-list" : `files-list-${section}`}
      grow={1}
      minH={0}
      onDropHover={setDraggingMedia}
      onDropFiles={(paths) => {
        setDraggingMedia(false);
        if (paths.length > 0) void importDroppedMediaFiles(paths);
      }}
    >
      <DropOverlay visible={draggingMedia} />
      {showSearch && setInputValue ? (
        <row id="files-list-search" align="center" gap={8} shrink={false} minH={embeddedSearch ? 44 : 32} mx={embeddedSearch ? 0 : 12} mt={embeddedSearch ? 0 : 8} mb={embeddedSearch ? 0 : 2} px={embeddedSearch ? 14 : 4} border={embeddedSearch ? tk.c.borderWeak : undefined} borderSides={embeddedSearch ? [0, 0, 1, 0] : undefined}>
          <Icon icon={Icons.stella.Search} size={15} strokeWidth={1.75} color={tk.c.textWeak} />
          <input
            id={SEARCH_INPUT_ID}
            grow={1}
            minW={0}
            h={28}
            value={inputValue}
            placeholder="Search anything"
            placeholderColor={tk.c.textBase}
            label="Search anything"
            {...look(embeddedSearch ? fontSize.sm : fontSize.base, 400)}
            color={tk.c.textStrong}
            keys={["Escape"]}
            onFocus={(focused) => {
              if (focused && !searchOpen) displaySearchStore.open();
            }}
            onInput={setInputValue}
            onKey={(event) => {
              if (event.key !== "Escape") return;
              displaySearchStore.close();
              dismissLayer?.();
            }}
          />
        </row>
      ) : null}

      {!query && idleContent ? (
        idleContent
      ) : items.length === 0 ? (
        query ? (
          <EmptyState
            id="files-list-no-matches"
            motif="search"
            size={embedded ? "compact" : "regular"}
            searching={searchingOlderActivity}
            title={searchingOlderActivity ? "Searching…" : "No matches"}
            detail={searchingOlderActivity ? undefined : `“${inputValue.trim()}”`}
            body={searchingOlderActivity ? "Looking through older activity." : undefined}
          />
        ) : showSearch ? (
          <EmptyState
            id="files-list-search-idle"
            motif="search"
            size={embedded ? "compact" : "regular"}
            title="Nothing to search yet"
            body="Files and tasks appear here as you work with Stella."
          />
        ) : (
          <EmptyState id="files-list-empty" motif="files" size={embedded ? "compact" : "regular"} title="No files yet" body="Files from Stella show up here." />
        )
      ) : (
        <col id={`files-list-scroll-${section}`} grow={1} minH={0} maxH={embedded ? 380 : undefined} scrollY pt={embedded ? 4 : 8} px={embedded ? 4 : 10} pb={embedded ? 4 : 14} onScroll={onScroll}>
          <col role="list" gap={10}>
            {itemGroups.map((group) => (
              <col key={group.id} gap={1}>
                <text role="heading" {...look(fontSize.xs, 500, { em: 0.04 })} textCase="upper" px={6} py={4} color={tk.c.textWeak}>
                  {RECENCY_LABELS[group.id] ?? SEARCH_GROUP_LABELS[group.id as SearchGroupId] ?? group.id}
                </text>
                <col role="list" gap={1}>
                  {group.items.map((item) =>
                    item.kind === "agentGroup" ? (
                      <AgentGroupRow key={item.id} id={item.id} hierarchy={item.hierarchy} conversationId={conversationId} expanded={query ? true : expandedGroupIds.has(item.id)} onToggleId={toggleGroup} onPick={onPick} />
                    ) : item.kind === "agent" ? (
                      <AgentThreadRow key={item.id} task={item.task} conversationId={conversationId} onPick={onPick} />
                    ) : (
                      <FileItemRow key={item.id} entry={item.entry} onPick={onPick} />
                    ),
                  )}
                </col>
              </col>
            ))}
          </col>
        </col>
      )}
    </col>
  );
}

function WorkListFilesOnly({ section, idleContent, embedded, onPick }: { section: string; idleContent: ReactNode; embedded: boolean; onPick?: () => void }) {
  const { accountScope } = useCloudConversationSession();
  const { state } = useUiState();
  const entries = useWorkFileEntries();
  const { allItems } = usePreindexedFiles(entries);
  return (
    <WorkListBody
      section={section}
      embedded={embedded}
      showSearch={false}
      idleContent={idleContent}
      onPick={onPick}
      query=""
      inputValue=""
      searchOpen={false}
      searchingOlderActivity={false}
      conversationId={state.conversationId}
      items={allItems}
      resetKey={`${accountScope}\0${state.conversationId ?? ""}`}
    />
  );
}

function WorkListSearchable({ section, idleContent, embedded, onPick }: { section: string; idleContent: ReactNode; embedded: boolean; onPick?: () => void }) {
  const chat = useChatRuntime();
  const activity = chat.conversation.activity;
  const { accountScope } = useCloudConversationSession();
  const { state } = useUiState();
  const panelOpen = useDisplayPanelOpen();
  const activeSection = useActiveSidebarSection();
  const searchOpen = useDisplaySearchOpen();
  const { entries, searchEntries } = useWorkFileEntriesForSearch(searchOpen);
  const storedQuery = useDisplaySearchQuery();
  const focusRequest = useDisplaySearchFocusRequest();
  const [inputValue, setInputValue] = useState(storedQuery);
  const deferredQuery = useDeferredValue(inputValue.trim().toLowerCase());
  const renderedAccountScopeRef = useRef(accountScope);

  useLayoutEffect(() => {
    if (renderedAccountScopeRef.current === accountScope) return;
    renderedAccountScopeRef.current = accountScope;
    displaySearchStore.close();
    setInputValue("");
  }, [accountScope]);

  useEffect(() => {
    if (!searchOpen) {
      setInputValue("");
      return;
    }
    const timer = setTimeout(() => displaySearchStore.setQuery(inputValue), 120);
    return () => clearTimeout(timer);
  }, [inputValue, searchOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    void stella.engine.focus(SEARCH_INPUT_ID);
  }, [focusRequest, searchOpen]);

  useEffect(() => {
    if (embedded) return;
    if (searchOpen && (!panelOpen || activeSection !== "home")) displaySearchStore.close();
  }, [activeSection, embedded, panelOpen, searchOpen]);

  const query = searchOpen ? deferredQuery : "";

  useEffect(() => {
    if (!query || !activity.hasOlder || activity.isLoadingOlder) return;
    activity.loadOlder();
  }, [activity.hasOlder, activity.isLoadingOlder, activity.loadOlder, query]);

  const searchingOlderActivity = Boolean(query && (activity.hasOlder || activity.isLoadingOlder));
  const { indexed: indexedFiles } = usePreindexedFiles(searchEntries);
  const { allItems } = usePreindexedFiles(entries);

  const hasQuery = query.length > 0;
  const tasks = hasQuery ? chat.conversation.tasks : EMPTY_TASKS;
  const indexedAgents = useMemo<IndexedWorkItem[]>(() => {
    if (!hasQuery || tasks.length === 0) return [];
    const grouped = groupActivityTasks(tasks);
    const out: IndexedWorkItem[] = new Array(grouped.length);
    for (let i = 0; i < grouped.length; i += 1) {
      const row = grouped[i]!;
      const item: WorkItem =
        row.kind === "task"
          ? { kind: "agent", id: `agent:${row.task.id}`, timestamp: taskTimestamp(row.task), task: row.task }
          : { kind: "agentGroup", id: `agent:${row.hierarchy.owner.id}`, timestamp: taskTimestamp(row.hierarchy.owner), hierarchy: row.hierarchy };
      out[i] = { item, searchLower: getActivityRowSearchText(row).toLowerCase() };
    }
    out.sort((a, b) => compareWorkItems(a.item, b.item));
    return out;
  }, [hasQuery, tasks]);

  // Files rank by relevance: exact name and path matches first (every file the plain substring
  // filter found, best placed first), then files whose words all match, then related files.
  // Matching tasks sit between matching files and related ones, newest first.
  const results = useMemo<SearchResults | null>(() => {
    if (!query) return null;
    const hits = searchFileIndex(fileSearchIndexFor(indexedFiles), query);
    const groupOf = new Map<string, SearchGroupId>();
    const matched: WorkItem[] = [];
    const related: WorkItem[] = [];
    for (const hit of hits) {
      const item = indexedFiles[hit.index]!.item;
      if (hit.tier > 0) matched.push(item);
      else {
        related.push(item);
        groupOf.set(item.id, "related");
      }
    }
    const tasks: WorkItem[] = [];
    for (let i = 0; i < indexedAgents.length; i += 1) {
      const entry = indexedAgents[i]!;
      if (!entry.searchLower.includes(query)) continue;
      tasks.push(entry.item);
      groupOf.set(entry.item.id, "tasks");
    }
    return { items: [...matched, ...tasks, ...related], groupOf };
  }, [indexedAgents, indexedFiles, query]);
  const items = results?.items ?? allItems;

  return (
    <WorkListBody
      section={section}
      embedded={embedded}
      showSearch
      idleContent={idleContent}
      onPick={onPick}
      query={query}
      inputValue={inputValue}
      setInputValue={setInputValue}
      searchOpen={searchOpen}
      searchingOlderActivity={searchingOlderActivity}
      conversationId={state.conversationId}
      items={items}
      groupOf={results?.groupOf}
      resetKey={`${accountScope}\0${deferredQuery}\0${searchOpen ? 1 : 0}\0${state.conversationId ?? ""}`}
    />
  );
}

/** desktop-ui's `WorkList`: the conversation's files (and, while searching, its agents) by recency, with search on Home. */
export function WorkList({ section = "files", idleContent = null, embedded = false, onPick }: WorkListProps) {
  if (section === "home") {
    return <WorkListSearchable section={section} idleContent={idleContent} embedded={embedded} onPick={onPick} />;
  }
  return <WorkListFilesOnly section={section} idleContent={idleContent} embedded={embedded} onPick={onPick} />;
}

/** desktop-ui's `.work-section`: the Files section body. */
export function FilesSection() {
  return (
    <col id="work-section" grow={1} minH={0} minW={0} clip={0}>
      <col id="work-section-body" grow={1} minH={0} minW={0} w="full" maxW={880} px={20} selfAlign="center" clip={0}>
        <WorkList section="files" />
      </col>
    </col>
  );
}
