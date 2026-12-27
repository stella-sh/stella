import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useT, translateNow } from "@/shared/i18n";
import { useChatRuntime } from "@/context/use-chat-runtime";
import { useUiState } from "@/context/ui-state";
import { flattenActivityTasks, getActivityRowSearchText, groupActivityTasks, summarizeCompactActivity, type TaskItem } from "@/features/chat/lib/event-transforms";
import { displaySearchStore, useDisplaySearchFocusRequest, useDisplaySearchOpen, useDisplaySearchQuery } from "@/features/workspace-display/display-search-store";
import { forgetArtifactFileEntry } from "@/features/workspace-display/files-index";
import { useWorkFileEntries, useWorkFileEntriesForSearch, type WorkFileEntry } from "@/features/workspace-display/work-files";
import { buildFileSearchIndex, searchFileIndex, type FileSearchIndex } from "@/features/workspace-display/file-search";
import { splitWorkFiles, workFileKinds } from "@/features/workspace-display/file-kinds";
import { fileExtensionOf, type FileCategory } from "@stella/contracts/file-categories";
import { useViewState } from "@/platform/view-state/view-state";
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
import { openWithMenuItem } from "@/shared/lib/open-with";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { AutomaticCopies, useHasAutomaticCopies } from "@/features/cloud/AutomaticCopies";
import { useBackendAccountEpoch, useBackendValue, useLocalOwnerMode } from "@/platform/backend/use-backend-view";
import { DriveNotices } from "@/features/cloud/DriveNotices";
import { deleteFromDrive, openDriveTrashTab } from "@/features/cloud/drive-trash";
import { folderKeepPath, keepMenuItems, useDriveKeep, useDriveKeepView } from "@/features/cloud/drive-keep";
import { KeptMark, LocalOnlyMark, localOnlyTitle } from "@/features/cloud/DriveKeepMark";
import { openConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { driveSaveMenuItem } from "@/features/cloud/drive-save";
import { cloudDriveEntry } from "@/features/workspace-display/derive-conversation-files";
import { contextMenu, type MenuItem } from "../../chat/context-menu";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { fileFromPath } from "../../chat/attach-paths";
import { EmptyState, Icon, Icons, showToast, withStroke, type IconData } from "../../kit";
import { useDismissLayer } from "../../kit/dismiss-layer";
import { alpha, derive, fontSize, look, mixOklch, radius, useTokens, type Tokens } from "../../theme";
import { AgentLifecycleStatusIcon, CompactChildState } from "../workspace/activity-rows";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { openIndexedView, prefetchIndexedView } from "../../apps/open-indexed-view";
import { setViewKind, useIndexedViews, viewKindOf } from "../../apps/view-kind";
import { FileTilePreview, KindFace } from "./file-tile-preview";
import { useViewIcon } from "../../views/ViewRenderer";

export const WORK_PAGE_SIZE = 50;
export const WORK_PAGE_END_THRESHOLD_PX = 160;
const SEARCH_INPUT_ID = "files-list-search-input";

type WorkEntry = WorkFileEntry;

type ActivityHierarchy = Extract<ReturnType<typeof groupActivityTasks>[number], { kind: "hierarchy" }>["hierarchy"];

type WorkItem =
  | { kind: "agent"; id: string; timestamp: number; task: TaskItem }
  | { kind: "agentGroup"; id: string; timestamp: number; hierarchy: ActivityHierarchy }
  | { kind: "file"; id: string; timestamp: number; entry: WorkEntry }
  | { kind: "view"; id: string; timestamp: number; view: IndexedView };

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

const RECENCY_LABEL_KEYS: Record<string, string> = { today: "shell.files.recency.today", yesterday: "shell.files.recency.yesterday", thisWeek: "shell.files.recency.thisWeek", thisMonth: "shell.files.recency.thisMonth", older: "shell.files.recency.older" };

/** While searching, results are grouped by how they match instead of by date. */
type SearchGroupId = "files" | "views" | "tasks" | "related";
const SEARCH_GROUP_LABEL_KEYS: Record<SearchGroupId, string> = { files: "shell.files.searchGroup.files", views: "shell.dock.appsAndViews", tasks: "shell.files.searchGroup.tasks", related: "shell.files.searchGroup.related" };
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

const ItemRow = memo(function ItemRow({ title, label, onPress, onContextMenu, leading, text, badge, meta, metaTitle, trailing, compact, children, nested = false }: { title: string; label: string; onPress: () => void; onContextMenu?: (at: { x: number; y: number }) => void; leading: ReactNode; text: string; badge?: ReactNode; meta: string; metaTitle?: string; trailing?: ReactNode; compact?: boolean; children?: ReactNode; nested?: boolean }) {
  const t = useTokens();
  const l = filesLook(t);
  return (
    <row role="listitem" align={compact ? "stretch" : "center"} gap={2} radius={radius.sm} hover={l.rowHover} hoverGroup ml={nested ? 22 : 0} onContextMenu={onContextMenu}>
      <col role="button" label={label} title={title} focusable grow={1} minW={0} gap={compact ? 5 : 0} h={compact ? undefined : 30} py={compact ? 6 : 0} px={6} justify="center" radius={radius.sm} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.sm }} onPress={onPress}>
        <row align="center" gap={8} minW={0}>
          {leading}
          <text {...ROW_TEXT} grow={badge ? undefined : 1} minW={0} color={t.c.textStrong} nowrap truncate>
            {text}
          </text>
          {badge ? (
            <row grow={1} minW={0}>
              {badge}
            </row>
          ) : null}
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

const RowAction = memo(function RowAction({ label, icon, iconSize, strokeWidth, onPress }: { label: string; icon: (typeof Icons.stella)[keyof typeof Icons.stella]; iconSize: number; strokeWidth: number; onPress: () => void }) {
  const t = useTokens();
  const l = filesLook(t);
  return (
    <col justify="center" shrink={false} mr={4}>
      <box role="button" label={label} title={label} focusable w={20} h={20} center radius={radius.sm} hoverOpacity={[0, 1]} hover={l.actionHover} hoverColor={t.c.textStrong} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.sm }} onPress={onPress}>
        <Icon icon={icon} size={iconSize} strokeWidth={strokeWidth} color={t.c.textMuted} />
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
      meta={task.source === "claude-native" ? t("shell.files.claudeReadOnly") : t("shell.sidebar.taskSource")}
    />
  );
});

const AgentGroupRow = memo(function AgentGroupRow({ id, hierarchy, conversationId, expanded, onToggleId, onPick }: { id: string; hierarchy: ActivityHierarchy; conversationId: string | null; expanded: boolean; onToggleId: (id: string) => void; onPick?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const owner = hierarchy.owner;
  const descendants = useMemo(() => flattenActivityTasks(hierarchy.children), [hierarchy.children]);
  const summary = useMemo(() => summarizeCompactActivity(descendants), [descendants]);
  const label = owner.description.trim() || owner.agentType || t("shell.files.agent");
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
            label={t("shell.files.focusTask")}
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

/** A file's menu (the desktop's own: open with, reveal, copy, keep, delete …) and what its row or tile says about where it is. */
function useFileEntryActions(entry: WorkEntry, open: () => void) {
  const t = useT();
  const keep = useDriveKeepView();
  const drive = entry.source === "drive";
  const folder = drive ? entry.folder : "";
  const onRemove = useCallback(() => forgetEntry(entry), [entry]);
  const onDelete = useCallback(() => {
    if (entry.filePath) void deleteFromDrive([entry.filePath]);
  }, [entry.filePath]);
  const keepRef = useRef(keep);
  keepRef.current = keep;
  const onContextMenu = useMemo(
    () =>
      contextMenu(async () => {
        const opening: MenuItem[] = [{ label: translateNow("contextMenu.open"), run: open }];
        const openWith = drive && entry.filePath ? await openWithMenuItem(driveLinkTarget(entry.filePath)) : null;
        if (openWith) opening.push(openWith);
        if (drive && entry.filePath) opening.push(driveSaveMenuItem(entry.filePath));
        if (drive && folder) opening.push({ label: translateNow("shell.files.showInFolder"), run: () => void openConversationFile(cloudDriveEntry({ path: folder, name: folder.split("/").pop() ?? folder, sizeBytes: 0, contentType: "", kind: "folder" }, Date.now())) });
        const own = drive || !entry.filePath ? [opening] : await fileMenu(entry.filePath, { open, image: entry.kind === "image" })();
        if (!drive) return [...own, [{ label: translateNow("contextMenu.removeFromList"), run: onRemove }]];
        const keeping = entry.filePath ? keepMenuItems(keepRef.current, entry.filePath, folder) : [];
        return [...own, ...(keeping.length > 0 ? [keeping] : []), [{ label: translateNow("shell.files.delete"), run: onDelete }]];
      }),
    [drive, entry.filePath, entry.kind, folder, onDelete, onRemove, open],
  );
  const kept = drive && entry.filePath ? Boolean(keep.onDemand && keep.get(entry.filePath)?.kept) : false;
  const held = drive ? entry.localOnly : undefined;
  const meta = held
    ? held.here ? t("shell.files.localOnlyHereMeta") : t("shell.files.localOnlyMeta", { device: held.deviceName || t("shell.files.localOnlyDevice") })
    : drive ? (folder ? t("shell.files.driveFolderMeta", { folder: folder.split("/").pop() ?? folder }) : t("shell.files.driveMeta")) : t("shell.files.fileMeta");
  const metaTitle = held
    ? localOnlyTitle(t, held)
    : drive ? (folder ? t("shell.files.driveFolderTitle", { folder }) : "Stella Drive") : undefined;
  return { drive, onRemove, onDelete, onContextMenu, kept, held, meta, metaTitle };
}

const FileItemRow = memo(function FileItemRow({ entry, onPick }: { entry: WorkEntry; onPick?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const open = useCallback(() => {
    onPick?.();
    openDisplayPayloadTab(entry.payload);
  }, [entry.payload, onPick]);
  const { drive, onRemove, onDelete, onContextMenu, kept, held, meta, metaTitle } = useFileEntryActions(entry, open);
  return (
    <ItemRow
      title={entry.filePath ?? entry.title}
      label={entry.title}
      onPress={open}
      onContextMenu={onContextMenu}
      leading={<DisplayTabIcon kind={entry.kind} size={17} color={tk.c.textWeak} />}
      text={entry.title}
      badge={held ? <LocalOnlyMark label={`${meta}. ${metaTitle}`} /> : kept ? <KeptMark /> : undefined}
      meta={meta}
      metaTitle={metaTitle}
      trailing={held ? undefined : drive ? <RowAction label={t("shell.files.deleteItem", { title: entry.title })} icon={Icons.stella.Trash2} iconSize={13} strokeWidth={1.9} onPress={onDelete} /> : <RowAction label={t("shell.files.removeItem", { title: entry.title })} icon={Icons.stella.X} iconSize={12} strokeWidth={2.2} onPress={onRemove} />}
    />
  );
});

/** A View or App from the Apps index (on any device of the account), found by its name. */
const ViewItemRow = memo(function ViewItemRow({ view, onPick }: { view: IndexedView; onPick?: () => void }) {
  const t = useT();
  const tk = useTokens();
  const icon = useViewIcon(view.icon) ?? Icons.stella.AppWindowMac;
  const open = useCallback(() => {
    onPick?.();
    openIndexedView(view).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
  }, [onPick, view]);
  return (
    <col w="full" onHover={(inside: boolean) => { if (inside) prefetchIndexedView(view); }}>
      <ItemRow
        title={view.title}
        label={view.title}
        onPress={open}
        leading={<Icon icon={icon} size={16} strokeWidth={1.75} color={tk.c.textWeak} />}
        text={view.title}
        meta={viewKindOf(view) === "app" ? t("shell.files.appMeta") : t("shell.files.viewMeta")}
      />
    </col>
  );
});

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
  const files = paths.map((filePath) => fileFromPath(filePath));
  const supported = files.filter(isSupportedMediaFile);
  if (supported.length === 0) {
    notifyMediaGenerationError(new Error(translateNow("shell.files.dropMediaOnly")));
    return;
  }
  try {
    for (const file of supported) await importLocalMedia(file);
    if (supported.length < files.length) notifyMediaGenerationError(new Error(translateNow("shell.files.skippedNonMedia")));
  } catch (error) {
    notifyMediaGenerationError(error);
  }
};

type WorkListProps = { section?: "home" | "files" | string; idleContent?: ReactNode; embedded?: boolean; onPick?: () => void };

function WorkListLanding({ section, idleContent, embedded, onPick }: { section: string; idleContent: ReactNode; embedded: boolean; onPick?: () => void }) {
  const entries = useWorkFileEntries();
  return <WorkListFilesOnly section={section} idleContent={idleContent} embedded={embedded} onPick={onPick} entries={splitWorkFiles(entries).everyday} />;
}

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
  const t = useT();
  const tk = useTokens();
  const [draggingMedia, setDraggingMedia] = useState(false);
  const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() => new Set());
  const [windowRange, setWindowRange] = useState<{ first: number; last: number }>(() => ({ first: 0, last: WORK_PAGE_SIZE }));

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
    setWindowRange({ first: 0, last: WORK_PAGE_SIZE });
  }, [resetKey]);

  const bucketNowMs = Math.floor(Date.now() / 60000) * 60000;
  const flatRows = useMemo<Array<{ kind: "heading"; key: string; label: string; gapTop: boolean } | { kind: "item"; key: string; item: WorkItem }>>(() => {
    const groups = groupOf ? groupConsecutive(items, groupOf) : bucketByRecency(items, (item) => item.timestamp, bucketNowMs);
    const out: Array<{ kind: "heading"; key: string; label: string; gapTop: boolean } | { kind: "item"; key: string; item: WorkItem }> = [];
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g]!;
      out.push({
        kind: "heading",
        key: `h:${group.id}`,
        label: t(RECENCY_LABEL_KEYS[group.id] ?? SEARCH_GROUP_LABEL_KEYS[group.id as SearchGroupId] ?? group.id),
        gapTop: g > 0,
      });
      for (const item of group.items) out.push({ kind: "item", key: item.id, item });
    }
    return out;
  }, [bucketNowMs, groupOf, items, t]);

  const onVisibleRows = useCallback((visible: { first: number; last: number }) => {
    const first = Math.max(0, visible.first - 10);
    const last = visible.last + 14;
    setWindowRange((prev) => (prev.first === first && prev.last === last ? prev : { first, last }));
  }, []);
  const virtualized = flatRows.length > WORK_PAGE_SIZE;

  const embeddedSearch = embedded && showSearch;
  const dismissLayer = useDismissLayer();
  // Which Drive files (and their folders) are kept on this computer, for the rows' marks and menus.
  const keepPaths = useMemo(() => {
    const found = new Set<string>();
    for (const item of items) {
      if (item.kind !== "file" || item.entry.source !== "drive") continue;
      found.add(item.entry.filePath);
      if (item.entry.folder) found.add(folderKeepPath(item.entry.folder));
    }
    return [...found].sort();
  }, [items]);
  useDriveKeep(keepPaths);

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
          <Icon icon={Icons.stella.Search} size={15} strokeWidth={1.75} color={tk.c.textMuted} />
          <input
            id={SEARCH_INPUT_ID}
            enter="none"
            grow={1}
            minW={0}
            h={28}
            value={inputValue}
            placeholder={t("shell.files.searchPlaceholder")}
            placeholderColor={tk.c.textBase}
            label={t("shell.files.searchPlaceholder")}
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
            title={searchingOlderActivity ? t("shell.files.searching") : t("shell.files.noMatches")}
            detail={searchingOlderActivity ? undefined : t("shell.quotedQuery", { query })}
            body={searchingOlderActivity ? t("shell.files.searchingOlder") : undefined}
          />
        ) : showSearch ? (
          <EmptyState
            id="files-list-search-idle"
            motif="search"
            size={embedded ? "compact" : "regular"}
            title={t("shell.files.searchIdleTitle")}
            body={t("shell.files.searchIdleBody")}
          />
        ) : (
          <EmptyState id="files-list-empty" motif="files" size={embedded ? "compact" : "regular"} title={t("shell.files.emptyTitle")} body={t("shell.files.emptyBody")} />
        )
      ) : (
        <col id={`files-list-scroll-${section}`} grow={1} minH={0} maxH={embedded ? 380 : undefined} scrollY pt={embedded ? 4 : 8} px={embedded ? 4 : 10} pb={embedded ? 4 : 14}>
          <list role="list" w="full" estimate={32} overscan={[8, 12]} growth={false} {...(virtualized ? { onVisibleRows } : {})}>
            {flatRows.map((row, idx) => {
              if (virtualized && (idx < windowRange.first || idx > windowRange.last)) {
                return <box key={row.key} w="full" h={row.kind === "heading" ? 24 : 32} />;
              }
              if (row.kind === "heading") {
                return (
                  <col key={row.key} w="full" pt={row.gapTop ? 10 : 0} pb={1}>
                    <text role="heading" {...look(fontSize.xs, 500, { em: 0.04 })} textCase="upper" px={6} py={4} color={tk.c.textWeak}>
                      {row.label}
                    </text>
                  </col>
                );
              }
              const { item } = row;
              return (
                <col key={row.key} w="full" pb={1}>
                  {item.kind === "agentGroup" ? (
                    <AgentGroupRow id={item.id} hierarchy={item.hierarchy} conversationId={conversationId} expanded={query ? true : expandedGroupIds.has(item.id)} onToggleId={toggleGroup} onPick={onPick} />
                  ) : item.kind === "agent" ? (
                    <AgentThreadRow task={item.task} conversationId={conversationId} onPick={onPick} />
                  ) : item.kind === "view" ? (
                    <ViewItemRow view={item.view} onPick={onPick} />
                  ) : (
                    <FileItemRow entry={item.entry} onPick={onPick} />
                  )}
                </col>
              );
            })}
          </list>
        </col>
      )}
    </col>
  );
}

function WorkListFilesOnly({ section, idleContent, embedded, onPick, entries }: { section: string; idleContent: ReactNode; embedded: boolean; onPick?: () => void; entries: readonly WorkEntry[] }) {
  const { accountScope } = useCloudConversationSession();
  const { state } = useUiState();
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

// Rune renders synchronously. Keep the previous results (and their caption) while
// typing, but cancel the pending search on the very commit that replaces the input.
function useFileSearchQuery(input: string, settled: string, commit: (value: string) => void) {
  const next = input.trim();
  useLayoutEffect(() => {
    if (next === settled) return;
    if (!next) {
      commit("");
      return;
    }
    const timer = setTimeout(() => commit(next), 160);
    return () => clearTimeout(timer);
  }, [next, settled, commit]);
  return next ? settled : "";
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
  const query = useFileSearchQuery(searchOpen ? inputValue : "", storedQuery, displaySearchStore.setQuery);
  const renderedAccountScopeRef = useRef(accountScope);

  useLayoutEffect(() => {
    if (renderedAccountScopeRef.current === accountScope) return;
    renderedAccountScopeRef.current = accountScope;
    displaySearchStore.close();
    setInputValue("");
  }, [accountScope]);

  useEffect(() => {
    if (!searchOpen) setInputValue("");
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    void stella.engine.focus(SEARCH_INPUT_ID);
  }, [focusRequest, searchOpen]);

  useEffect(() => {
    if (embedded) return;
    if (searchOpen && (!panelOpen || activeSection !== "home")) displaySearchStore.close();
  }, [activeSection, embedded, panelOpen, searchOpen]);

  const needle = query.toLowerCase();

  useEffect(() => {
    if (!query || !activity.hasOlder || activity.isLoadingOlder) return;
    activity.loadOlder();
  }, [activity.hasOlder, activity.isLoadingOlder, activity.loadOlder, query]);

  const searchingOlderActivity = Boolean(query && (activity.hasOlder || activity.isLoadingOlder));
  const { indexed: indexedFiles } = usePreindexedFiles(searchEntries);
  const { allItems } = usePreindexedFiles(splitWorkFiles(entries).everyday);

  const hasQuery = query.length > 0;
  const tasks = hasQuery ? chat.conversation.tasks : EMPTY_TASKS;
  const indexedViews = useIndexedViews().value;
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
  const hits = useMemo(() => needle ? searchFileIndex(fileSearchIndexFor(indexedFiles), needle) : null, [indexedFiles, needle]);
  const results = useMemo<SearchResults | null>(() => {
    if (!hits) return null;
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
    // Views and Apps by name, from the account's Apps index (so ones made on another device are found too), unless
    // the file list already has the same file.
    const listedPaths = new Set<string>();
    for (const item of [...matched, ...related]) if (item.kind === "file" && item.entry.filePath) listedPaths.add(item.entry.filePath);
    const views: WorkItem[] = [];
    for (const view of indexedViews ?? []) {
      if (listedPaths.has(view.filePath) || !`${view.title} ${view.slug}`.toLowerCase().includes(needle)) continue;
      const item: WorkItem = { kind: "view", id: `view:${view.id}`, timestamp: view.updatedAt, view };
      views.push(item);
      groupOf.set(item.id, "views");
    }
    views.sort(compareWorkItems);
    const tasks: WorkItem[] = [];
    for (let i = 0; i < indexedAgents.length; i += 1) {
      const entry = indexedAgents[i]!;
      if (!entry.searchLower.includes(needle)) continue;
      tasks.push(entry.item);
      groupOf.set(entry.item.id, "tasks");
    }
    return { items: [...matched, ...views, ...tasks, ...related], groupOf };
  }, [hits, indexedAgents, indexedFiles, indexedViews, needle]);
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
      resetKey={`${accountScope}\0${needle}\0${searchOpen ? 1 : 0}\0${state.conversationId ?? ""}`}
    />
  );
}

export function WorkList({ section = "files", idleContent = null, embedded = false, onPick }: WorkListProps) {
  if (section === "home") {
    return <WorkListSearchable section={section} idleContent={idleContent} embedded={embedded} onPick={onPick} />;
  }
  return <WorkListLanding section={section} idleContent={idleContent} embedded={embedded} onPick={onPick} />;
}


/* ── Files' grid: the files themselves as tiles, newest first by day, with their types as filters above ───── */

type GridType = "views" | FileCategory;
const GRID_TYPES: readonly GridType[] = ["images", "videos", "documents", "pages", "audio", "views", "code", "other"];
const TILE_MIN_W = 150;
const TILE_MAX_COLUMNS = 6;
const TILE_GAP = 16;
/** Tiles are a little wider than tall: most pictures and pages Stella makes are. */
const TILE_ASPECT = 0.82;
const TILE_TEXT_H = 44;
const GRID_PAD_X = 20;

type GridItem = { kind: "file"; id: string; timestamp: number; entry: WorkEntry; type: GridType } | { kind: "view"; id: string; timestamp: number; view: IndexedView; type: "views" };
type GridRow = { kind: "heading"; key: string; label: string; first: boolean } | { kind: "tiles"; key: string; items: GridItem[] };

const gridLook = (t: Tokens) =>
  derive(t, "files-grid", (k) => ({
    frame: mixOklch(k.c.foreground, k.dark ? 7 : 4.5, "transparent"),
    frameHover: mixOklch(k.c.foreground, k.dark ? 11 : 7, "transparent"),
    chip: mixOklch(k.c.foreground, k.dark ? 7 : 5, "transparent"),
    chipOn: k.c.textStrong,
    chipOnText: k.c.background,
    field: mixOklch(k.c.foreground, k.dark ? 7 : 4.5, "transparent"),
  }));

const entryPath = (entry: WorkEntry): string | null => {
  if (entry.source === "drive") return entry.filePath;
  const payload = entry.payload as { filePath?: unknown; asset?: { filePath?: unknown; filePaths?: unknown } };
  if (typeof payload.filePath === "string") return payload.filePath;
  if (typeof payload.asset?.filePath === "string") return payload.asset.filePath;
  return Array.isArray(payload.asset?.filePaths) && typeof payload.asset.filePaths[0] === "string" ? payload.asset.filePaths[0] : (entry.filePath ?? null);
};

const columnsFor = (width: number) => Math.min(TILE_MAX_COLUMNS, Math.max(2, Math.floor((width + TILE_GAP) / (TILE_MIN_W + TILE_GAP))));

/** When a tile's file was made, short: "2:14 PM" today, else the date. */
const tileTime = (ms: number, now: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const date = new Date(ms);
  const today = new Date(now);
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
};

const TILE_TITLE = look(fontSize.base, 500);

// Which tiles are near the screen (the list's visible rows), so only those load their pictures.
const useNearRows = () => {
  const [near, setNear] = useState({ first: 0, last: 8 });
  const onVisibleRows = useCallback((rows: { first: number; last: number }) => {
    setNear((prev) => (prev.first === rows.first - 2 && prev.last === rows.last + 4 ? prev : { first: rows.first - 2, last: rows.last + 4 }));
  }, []);
  return { near, onVisibleRows };
};

const TileFrame = ({ width, children, label, title, onPress, onContextMenu, badge, action }: { width: number; children: ReactNode; label: string; title: string; onPress: () => void; onContextMenu?: (at: { x: number; y: number }) => void; badge?: ReactNode; action?: ReactNode }) => {
  const tk = useTokens();
  const g = gridLook(tk);
  const h = Math.round(width * TILE_ASPECT);
  return (
    <col w={width} shrink={false} hoverGroup onContextMenu={onContextMenu}>
      <box role="button" label={label} title={title} focusable w={width} h={h} radius={radius.xl} fill={g.frame} hoverFill={g.frameHover} clip={12} focusRing={{ width: 2, offset: 2, color: tk.c.ring, radius: radius.xl }} onPress={onPress}>
        {children}
        {badge ? <row absolute={{ left: 8, bottom: 8 }} h={22} px={5} radius={radius.full} align="center" fill={alpha(tk.c.background, 0.86)}>{badge}</row> : null}
      </box>
      {action ? <row absolute={{ right: 6, top: 6 }} hoverOpacity={[0, 1]} motion={{ dur: 0.12 }}>{action}</row> : null}
    </col>
  );
};

const TileCaption = ({ width, text, meta, metaTitle, onPress }: { width: number; text: string; meta: string; metaTitle?: string; onPress: () => void }) => {
  const tk = useTokens();
  return (
    <col w={width} h={TILE_TEXT_H} pt={8} px={2} gap={1} a11yHidden onPress={onPress}>
      <text {...TILE_TITLE} color={tk.c.textStrong} nowrap truncate>{text}</text>
      <text {...META_TEXT} color={tk.c.textWeak} title={metaTitle} features="'tnum' 1" nowrap truncate>{meta}</text>
    </col>
  );
};

const TileAction = ({ label, icon, onPress }: { label: string; icon: IconData; onPress: () => void }) => {
  const tk = useTokens();
  return (
    <box role="button" label={label} title={label} focusable w={26} h={26} radius={radius.full} center fill={alpha(tk.c.background, 0.88)} hover={tk.c.background} shadows={tk.shadow.sm} onPress={onPress}>
      <Icon icon={icon} size={12} strokeWidth={2} color={tk.c.textStrong} />
    </box>
  );
};

const FileTile = memo(function FileTile({ entry, width, wanted, now }: { entry: WorkEntry; width: number; wanted: boolean; now: number }) {
  const t = useT();
  const open = useCallback(() => openDisplayPayloadTab(entry.payload), [entry.payload]);
  const { drive, onRemove, onDelete, onContextMenu, kept, held, meta, metaTitle } = useFileEntryActions(entry, open);
  const extension = fileExtensionOf(entry.filePath || entry.title).toUpperCase();
  const when = held ? meta : [extension, tileTime(entry.createdAt, now)].filter(Boolean).join(" · ");
  return (
    <col w={width} shrink={false}>
      <TileFrame
        width={width}
        label={entry.title}
        title={entry.filePath ?? entry.title}
        onPress={open}
        onContextMenu={onContextMenu}
        badge={held ? <LocalOnlyMark label={`${meta}. ${metaTitle ?? ""}`} /> : kept ? <KeptMark /> : undefined}
        action={held ? undefined : drive ? <TileAction label={t("shell.files.deleteItem", { title: entry.title })} icon={withStroke(Icons.stella.Trash2, 1.9)} onPress={onDelete} /> : <TileAction label={t("shell.files.removeItem", { title: entry.title })} icon={withStroke(Icons.stella.X, 2.2)} onPress={onRemove} />}
      >
        <FileTilePreview entry={entry} size={width} wanted={wanted} />
      </TileFrame>
      <TileCaption width={width} text={entry.title} meta={when} metaTitle={held ? metaTitle : drive ? (metaTitle ?? undefined) : (entry.filePath ?? undefined)} onPress={open} />
    </col>
  );
});

const ViewTile = memo(function ViewTile({ view, width, now }: { view: IndexedView; width: number; now: number }) {
  const t = useT();
  const icon = useViewIcon(view.icon) ?? Icons.stella.AppWindowMac;
  const open = useCallback(() => {
    openIndexedView(view).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
  }, [view]);
  const onContextMenu = useMemo(
    () => contextMenu(() => [[{ label: translateNow("contextMenu.open"), run: open }], [{ label: translateNow("app.apps.addToApps"), run: () => void setViewKind(view, "app") }]]),
    [open, view],
  );
  return (
    <col w={width} shrink={false} onHover={(inside: boolean) => { if (inside) prefetchIndexedView(view); }}>
      <TileFrame width={width} label={view.title} title={view.title} onPress={open} onContextMenu={onContextMenu}>
        <KindFace entry={{ kind: "canvas", title: view.title }} icon={icon} />
      </TileFrame>
      <TileCaption width={width} text={view.title} meta={`${t("shell.files.viewMeta")} · ${tileTime(view.updatedAt, now)}`} onPress={open} />
    </col>
  );
});

const FilterChip = ({ id, label, on, onPress }: { id: string; label: string; on: boolean; onPress: () => void }) => {
  const tk = useTokens();
  const g = gridLook(tk);
  return (
    <box id={id} role="button" label={label} selected={on} focusable h={30} px={13} radius={radius.full} center shrink={false} fill={on ? g.chipOn : g.chip} hover={on ? g.chipOn : mixOklch(tk.c.foreground, 10, "transparent")} focusRing={{ width: 2, offset: 1, color: tk.c.ring, radius: radius.full }} motion={{ dur: 0.12 }} onPress={onPress}>
      <text {...look(fontSize.sm, 500)} color={on ? g.chipOnText : tk.c.textBase} nowrap>{label}</text>
    </box>
  );
};

const NO_VIEWS: readonly IndexedView[] = [];

function FilesGrid({ entries, footer }: { entries: readonly WorkEntry[]; footer: ReactNode }) {
  const t = useT();
  const tk = useTokens();
  const g = gridLook(tk);
  const [type, setType] = useViewState<GridType | "all">("files.type", "all");
  const [query, setQuery] = useState("");
  const [settled, setSettled] = useState("");
  const caption = useFileSearchQuery(query, settled, setSettled);
  const needle = caption.toLowerCase();
  const [width, setWidth] = useState(0);
  const [dragging, setDragging] = useState(false);
  const views = useIndexedViews().value ?? NO_VIEWS;
  const kinds = workFileKinds(entries);

  const all = useMemo<GridItem[]>(() => {
    const out: GridItem[] = [];
    const paths = new Set<string>();
    // One tile per file: the same picture can be listed as made in a chat and as opened from the viewer.
    const order = entries.map((entry, index) => ({ entry, index, at: Number.isFinite(entry.createdAt) ? entry.createdAt : 0 })).sort((a, b) => b.at - a.at);
    for (const { entry, index, at } of order) {
      const path = entryPath(entry);
      if (path && paths.has(path)) continue;
      if (path) paths.add(path);
      out.push({ kind: "file", id: `file:${entry.id}`, timestamp: at, entry, type: kinds[index]!.category });
    }
    for (const view of views) {
      if (viewKindOf(view) === "app" || paths.has(view.filePath)) continue;
      out.push({ kind: "view", id: `view:${view.id}`, timestamp: view.updatedAt, view, type: "views" });
    }
    return out.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
  }, [entries, kinds, views]);
  const everydayIds = useMemo(() => new Set(entries.filter((_, index) => kinds[index]!.everyday).map((entry) => `file:${entry.id}`)), [entries, kinds]);
  const present = useMemo(() => GRID_TYPES.filter((gt) => all.some((item) => item.type === gt)), [all]);
  const active = type !== "all" && present.includes(type) ? type : "all";

  // Keep the ranked index for the current category across edits. Only build it on search.
  const pool = useMemo(() => active === "all" ? all : all.filter((item) => item.type === active), [active, all]);
  const searching = Boolean(needle);
  const index = useMemo(() => {
    if (!searching) return null;
    return buildFileSearchIndex(pool.map((item) => (item.kind === "file" ? { name: item.entry.title, path: item.entry.filePath, contentType: item.entry.source === "drive" ? item.entry.contentType : null, kind: item.entry.kind } : { name: item.view.title, path: item.view.filePath, contentType: null, kind: "canvas" as const })));
  }, [pool, searching]);
  const shown = useMemo(() => {
    // "All" hides code, logs and the rest outside search.
    if (!index) return active === "all" ? pool.filter((item) => item.kind === "view" || everydayIds.has(item.id)) : pool;
    return searchFileIndex(index, needle).filter((hit) => hit.tier > 0).map((hit) => pool[hit.index]!);
  }, [active, everydayIds, index, needle, pool]);

  const inner = Math.max(0, width - GRID_PAD_X * 2);
  const columns = columnsFor(inner || 600);
  const tileW = Math.floor((inner - TILE_GAP * (columns - 1)) / columns);
  const now = Math.floor(Date.now() / 60000) * 60000;
  const rows = useMemo<GridRow[]>(() => {
    const out: GridRow[] = [];
    const add = (items: readonly GridItem[]) => {
      for (let i = 0; i < items.length; i += columns) out.push({ kind: "tiles", key: `tiles:${items[i]!.id}`, items: items.slice(i, i + columns) });
    };
    if (needle) {
      add(shown);
      return out;
    }
    for (const bucket of bucketByRecency(shown, (item) => item.timestamp, now)) {
      out.push({ kind: "heading", key: `h:${bucket.id}`, label: t(RECENCY_LABEL_KEYS[bucket.id] ?? bucket.id), first: out.length === 0 });
      add(bucket.items);
    }
    return out;
  }, [columns, needle, now, shown, t]);

  const keepPaths = useMemo(() => {
    const found = new Set<string>();
    for (const item of shown) {
      if (item.kind !== "file" || item.entry.source !== "drive") continue;
      found.add(item.entry.filePath);
      if (item.entry.folder) found.add(folderKeepPath(item.entry.folder));
    }
    return [...found].sort();
  }, [shown]);
  useDriveKeep(keepPaths);
  const { near, onVisibleRows } = useNearRows();
  const typeLabel = (gt: GridType) => (gt === "views" ? t("app.apps.viewsHeading") : t(`mobile.activityHub.files.types.${gt}`));

  return (
    <col
      id="files-grid"
      grow={1}
      minH={0}
      w="full"
      onSize={(r) => setWidth((w) => (Math.abs(w - r.w) < 0.5 ? w : r.w))}
      onDropHover={setDragging}
      onDropFiles={(paths) => {
        setDragging(false);
        if (paths.length > 0) void importDroppedMediaFiles(paths);
      }}
    >
      <DropOverlay visible={dragging} />
      <col id="files-grid-top" w="full" shrink={false} px={GRID_PAD_X} pt={14} pb={6} gap={10}>
        <row id="files-grid-search" h={36} px={12} gap={8} align="center" radius={radius["3xl"]} fill={g.field}>
          <Icon icon={Icons.stella.Search} size={15} strokeWidth={1.75} color={tk.c.textMuted} />
          <input id="files-grid-search-input" enter="none" grow={1} minW={0} h={28} value={query} placeholder={t("mobile.activityHub.files.searchPlaceholder")} placeholderColor={tk.c.textWeak} label={t("mobile.activityHub.files.searchPlaceholder")} {...look(fontSize.base, 400)} color={tk.c.textStrong} keys={["Escape"]} onInput={setQuery} onKey={() => setQuery("")} />
        </row>
        {present.length > 1 || all.some((item) => !everydayIds.has(item.id) && item.kind === "file") ? (
          <row id="files-grid-types" w="full" gap={6} wrap rowGap={6}>
            <FilterChip id="files-type-all" label={t("mobile.activityHub.files.types.all")} on={active === "all"} onPress={() => setType("all")} />
            {present.map((gt) => (
              <FilterChip key={gt} id={`files-type-${gt}`} label={typeLabel(gt)} on={active === gt} onPress={() => setType(active === gt ? "all" : gt)} />
            ))}
          </row>
        ) : null}
      </col>
      {rows.length === 0 ? (
        <col grow={1} minH={0} center>
          {needle || active !== "all" ? (
            <EmptyState id="files-grid-no-matches" motif="search" size="regular" title={t("shell.files.noMatches")} detail={needle ? t("shell.quotedQuery", { query: caption }) : undefined} />
          ) : (
            <EmptyState id="files-list-empty" motif="files" size="regular" title={t("shell.files.emptyTitle")} body={t("shell.files.emptyBody")} />
          )}
          <col w="full" pt={16}>{footer}</col>
        </col>
      ) : (
        <col id="files-grid-scroll" grow={1} minH={0} scrollY px={GRID_PAD_X} pb={18}>
          {width > 0 ? (
            <list key={`${columns}:${active}:${needle}`} role="list" w="full" estimate={Math.round(tileW * TILE_ASPECT) + TILE_TEXT_H + TILE_GAP} overscan={[2, 4]} growth={false} onVisibleRows={onVisibleRows}>
              {rows.map((row, index) =>
                row.kind === "heading" ? (
                  <text key={row.key} role="heading" {...look(fontSize.sm, 600)} color={tk.c.textBase} pt={row.first ? 6 : 18} pb={10}>
                    {row.label}
                  </text>
                ) : (
                  <row key={row.key} w="full" gap={TILE_GAP} pb={TILE_GAP}>
                    {row.items.map((item) =>
                      item.kind === "file" ? (
                        <FileTile key={item.id} entry={item.entry} width={tileW} wanted={index >= near.first && index <= near.last} now={now} />
                      ) : (
                        <ViewTile key={item.id} view={item.view} width={tileW} now={now} />
                      ),
                    )}
                  </row>
                ),
              )}
            </list>
          ) : null}
          <col w="full" pt={6}>{footer}</col>
        </col>
      )}
    </col>
  );
}
const TRASH_PEEK_ARGS = { limit: 1 };
const VIEW_TRASH_ARGS = {};

const RecentlyDeletedLink = memo(function RecentlyDeletedLink() {
  const t = useT();
  const tk = useTokens();
  const l = filesLook(tk);
  const { isCloudConversationReady } = useCloudConversationSession();
  const localOwner = useLocalOwnerMode();
  const trash = useBackendValue("drive.trash", isCloudConversationReady || localOwner ? TRASH_PEEK_ARGS : "skip");
  const removedViews = useBackendValue("viewIndex.trash", isCloudConversationReady || localOwner ? VIEW_TRASH_ARGS : "skip");
  const count = (trash?.files ?? 0) + (removedViews?.length ?? 0);
  if (count === 0) return null;
  return (
    <row id="files-recently-deleted" role="button" label={t("shell.files.recentlyDeleted")} focusable shrink={false} align="center" gap={8} h={30} mx={10} mb={10} px={6} radius={radius.sm} hover={l.rowHover} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.sm }} onPress={() => void openDriveTrashTab()}>
      <Icon icon={Icons.stella.Trash2} size={15} strokeWidth={1.75} color={tk.c.textMuted} />
      <text {...ROW_TEXT} grow={1} minW={0} color={tk.c.textBase} nowrap truncate>
        {t("shell.files.recentlyDeleted")}
      </text>
      <text {...META_TEXT} shrink={false} color={tk.c.textWeak} features="'tnum' 1">
        {count}
      </text>
    </row>
  );
});

const AutomaticCopiesLink = memo(function AutomaticCopiesLink({ onPress }: { onPress: () => void }) {
  const t = useT();
  const tk = useTokens();
  const { isCloudConversationReady } = useCloudConversationSession();
  if (!useHasAutomaticCopies(isCloudConversationReady)) return null;
  return (
    <row id="files-automatic-copies" role="button" label={t("shell.files.copies.title")} focusable shrink={false} align="center" gap={8} h={30} mx={10} mb={2} px={6} radius={radius.sm} hover={filesLook(tk).rowHover} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.sm }} onPress={onPress}>
      <Icon icon={Icons.stella.CloudIcon} size={15} strokeWidth={1.75} color={tk.c.textMuted} />
      <text {...ROW_TEXT} grow={1} minW={0} color={tk.c.textBase} nowrap truncate>{t("shell.files.copies.title")}</text>
      <Icon icon={Icons.stella.ChevronRight} size={14} color={tk.c.textMuted} />
    </row>
  );
});

const FilesSubheader = memo(function FilesSubheader({ title, onBack }: { title: string; onBack: () => void }) {
  const t = useT();
  const tk = useTokens();
  const l = filesLook(tk);
  return (
    <row id="files-other-back" role="button" label={t("shell.files.backToFiles")} focusable shrink={false} align="center" gap={6} h={32} mx={10} mt={8} px={6} radius={radius.sm} hover={l.rowHover} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.sm }} onPress={onBack}>
      <Icon icon={Icons.stella.ChevronLeft} size={15} strokeWidth={2} color={tk.c.textMuted} />
      <text {...look(fontSize.base, 500)} grow={1} minW={0} color={tk.c.textStrong} nowrap truncate>
        {title}
      </text>
    </row>
  );
});

export function FilesSection() {
  const t = useT();
  const entries = useWorkFileEntries();
  const epoch = useBackendAccountEpoch();
  const [copiesFor, setCopiesFor] = useState<number | null>(null);
  return (
    <col id="work-section" grow={1} minH={0} minW={0} clip={0}>
      <col id="work-section-body" grow={1} minH={0} minW={0} w="full" maxW={1280} selfAlign="center" clip={0}>
        <DriveNotices />
        {copiesFor === epoch ? (
          <col grow={1} minH={0} px={20}>
            <FilesSubheader title={t("shell.files.copies.title")} onBack={() => setCopiesFor(null)} />
            <AutomaticCopies />
          </col>
        ) : (
          <FilesGrid
            entries={entries}
            footer={
              <>
                <AutomaticCopiesLink onPress={() => setCopiesFor(epoch)} />
                <RecentlyDeletedLink />
              </>
            }
          />
        )}
      </col>
    </col>
  );
}
