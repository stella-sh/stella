import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { translateNow, useT, useTPlural } from "@/shared/i18n";
import { useCloudConversationSession } from "@/global/auth/hooks/use-cloud-conversation-session";
import { readBackendAccountEpoch, readBackendAccountSubject } from "@/platform/backend/backend-client";
import { useBackendAccountEpoch, useBackendView } from "@/platform/backend/use-backend-view";
import { forgetArtifactFileEntry, useFileEntries } from "@/features/workspace-display/files-index";
import { openDisplayPayloadTab } from "@/features/workspace-display/open-payload";
import { compareFileHits, fileSubstringHit, buildFileSearchIndexSteps, searchFileIndexSteps, type FileSearchHit, type FileSearchIndex } from "@/features/workspace-display/file-search";
import { useSearchDriveFiles } from "@/features/workspace-display/work-files";
import { openInList } from "@/shell/workspace-stage/viewer-siblings";
import { AutomaticCopies, useHasAutomaticCopies } from "@/features/cloud/AutomaticCopies";
import { deleteFromDrive, driveFilePath, driveFolderPath } from "@/features/cloud/drive-trash";
import { useDriveLocalOnlyFiles, type DriveLocalOnlyEntry } from "@/features/cloud/drive-local-only";
import { formatDriveFileLimit } from "@stella/contracts/drive-local-only";
import { removeCanvasHtmlItem } from "@/shell/display/canvas-tab/canvas-items";
import { removeGeneratedMediaItem } from "@/shell/display/payload-to-tab-spec";
import type { IndexedView } from "@stella/contracts/backend/view-index";
import { showToast } from "@/kit";
import { Icon } from "../../../../desktop-rune/ui/kit";
import { openIndexedView } from "../../../../desktop-rune/ui/apps/open-indexed-view";
import { setViewKind, useIndexedViews, viewKindOf } from "../../../../desktop-rune/ui/apps/view-kind";
import { contextMenu } from "../../../../desktop-rune/ui/chat/context-menu";
import { alpha, radius } from "../../../../desktop-rune/ui/theme";
import { useViewIcon } from "../../../../desktop-rune/ui/views/ViewRenderer";
import { phoneMenu, phoneSheet, type SheetAction } from "../ask";
import { glyph } from "../icons";
import { topBarOverride } from "../topbar-override";
import { useWindowSize } from "../stage";
import { GUTTER, PRESS, rt, TEXT, useRn } from "../kit";
import { EmptyState } from "./EmptyState";
import { FileThumbnail, frameFill } from "./files/FileThumbnail";
import { FolderShelf } from "./files/FolderShelf";
import { columnsFor, FILE_TYPES, fileRows, fileTime, folderEntries, pastSection, shownName, TILE_GAP, type DriveListing, type FileRow, type FileType, type FolderEntry, type SortOrder, type SourceFilter, type TypeFilter } from "./files/model";
import { RecentlyDeletedView } from "./files/RecentlyDeletedView";
import { SEARCH_STACK_HEIGHT, SearchStack } from "./files/SearchStack";
import { filesView, useFilesViewMode } from "./files/top-bar";
import { TypeStrip, type TypeOption } from "./files/TypeStrip";

// packages/mobile's FilesPage: every file Stella made or kept for you, newest first in sections by
// day (or by name), as a grid of tiles or a list of rows, with the Drive's folders on a shelf above,
// the types present as a strip at the top, and search, source filter and sort at the bottom. The
// account's views (all but the ones kept in Apps) are here too, opening live when tapped.

const DRIVE_VIEW_ARGS = { limit: 200 };
const TRASH_VIEW_ARGS = { limit: 500 };
const NO_DRIVE: DriveListing[] = [];
const NO_VIEWS: IndexedView[] = [];
const ROW_THUMBNAIL = { width: 52, height: 60 };

type ListItem =
  | { kind: "section"; key: string; label: string; first: boolean }
  | { kind: "folders"; key: string; folders: FolderEntry[] }
  | { kind: "tiles"; key: string; rows: FileRow[]; detail: (row: FileRow) => string }
  | { kind: "row"; key: string; row: FileRow; detail: () => string };

const SECTION = TEXT.listSection;
const TILE_TITLE = rt(17, 600, -0.3, 21);
const TILE_DETAIL = rt(14, 500, 0, 18);
const EMPTY_FILTERED = rt(15, 500, 0, 21);
const TRASH_LINK_TITLE = rt(15, 600, -0.2, 20);
const TRASH_LINK_COUNT = rt(14, 500, 0, 18);

const PHONE_KIND: Partial<Record<FileType, string>> = { images: "image", videos: "video", audio: "audio", pages: "canvas", views: "canvas", code: "source-diff" };
const searchIndexes = new WeakMap<readonly FileRow[], FileSearchIndex>();
function* rankFiles(rows: readonly FileRow[], needle: string) {
  let index = searchIndexes.get(rows);
  if (!index) {
    index = yield* buildFileSearchIndexSteps(rows.map((row) => ({ name: row.title, folder: row.inFolder ?? "", extension: row.extension, kind: PHONE_KIND[row.type] ?? null })));
    searchIndexes.set(rows, index);
  }
  return yield* searchFileIndexSteps(index, needle);
}

// Tiers 4–2 always precede every word or related hit. Show that exact prefix
// in the input render, without waiting for the much costlier term index.
function useFileMatches(rows: readonly FileRow[], needle: string) {
  const searching = Boolean(needle);
  const literals = useMemo(() => searching ? rows.map((row) => {
    const name = row.title.toLowerCase();
    return { name, haystack: name + " " + (row.inFolder ?? "").toLowerCase() };
  }) : [], [rows, searching]);
  const request = useMemo(() => {
    if (!needle) return null;
    const hits: FileSearchHit[] = [];
    literals.forEach(({ name, haystack }, index) => {
      const hit = fileSubstringHit(name, haystack, index, needle);
      if (hit) hits.push(hit);
    });
    return { rows, needle, hits: hits.sort(compareFileHits) };
  }, [rows, needle, literals]);
  const [result, setResult] = useState<{ request: typeof request; hits: FileSearchHit[] } | null>(null);
  useLayoutEffect(() => {
    if (!request) {
      setResult(null);
      return;
    }
    const steps = rankFiles(request.rows, request.needle);
    const run = () => {
      const until = Date.now() + 6;
      do {
        const step = steps.next();
        if (step.done) {
          setResult({ request, hits: step.value });
          return;
        }
      } while (Date.now() < until);
      timer = setTimeout(run, 0);
    };
    // Only the additional word/related results wait for a pause in typing.
    let timer = setTimeout(run, request.hits.length ? 100 : 0);
    return () => clearTimeout(timer);
  }, [request]);
  if (!request) return null;
  if (result?.request === request && (!request.hits.length || result.hits.length !== request.hits.length)) return result.hits;
  return request.hits.length ? request.hits : null;
}

const NO_MATCHES: FileRow[] = [];
const SEARCH_PAGE_ROWS = 24;
const safeId = (key: string): string => key.replace(/[^\w.-]+/gu, "_").slice(-80);

// The rows on screen (the list's `onVisibleRows`), so only files near it fetch their thumbnails.
let visible = { first: 0, last: 12 };
const visibleListeners = new Set<() => void>();
const noteVisible = (rows: { first: number; last: number }) => {
  if (rows.first === visible.first && rows.last === visible.last) return;
  visible = { first: rows.first, last: rows.last };
  for (const listener of visibleListeners) listener();
};
const subscribeVisible = (listener: () => void) => {
  visibleListeners.add(listener);
  return () => {
    visibleListeners.delete(listener);
  };
};
function useNearScreen(index: number): boolean {
  const near = useSyncExternalStore(subscribeVisible, () => index >= visible.first - 4 && index <= visible.last + 6);
  const [seen, setSeen] = useState(near);
  useEffect(() => {
    if (near) setSeen(true);
  }, [near]);
  return near || seen;
}

type Translate = ReturnType<typeof useT>;
/** Where a Drive file too large for the plan is: "On Studio PC only" (desktop Files' wording). */
const heldLabel = (t: Translate, held: DriveLocalOnlyEntry): string =>
  held.here ? t("shell.files.localOnlyHereMeta") : t("shell.files.localOnlyMeta", { device: held.deviceName || t("shell.files.localOnlyDevice") });
/** Why it is only there (desktop Files' hover text). */
const heldReason = (t: Translate, held: DriveLocalOnlyEntry): string => {
  const device = held.deviceName || t("shell.files.localOnlyDevice");
  const limit = held.limitBytes ? formatDriveFileLimit(held.limitBytes) : null;
  if (held.here) return limit ? t("shell.files.localOnlyHereTitle", { limit }) : t("shell.files.localOnlyHereTitleNoLimit");
  return limit ? t("shell.files.localOnlyTitle", { limit, device }) : t("shell.files.localOnlyTitleNoLimit", { device });
};

const canDeleteDriveRow = (row: FileRow, driveWritable: boolean): boolean =>
  driveWritable && row.liveDrive && Boolean(row.drivePath) && !row.driveOwner;

const forget = (row: FileRow) => {
  const entry = row.local;
  if (!entry) return;
  if (entry.source === "canvas") {
    if (entry.filePath) removeCanvasHtmlItem(entry.filePath);
  } else if (entry.source === "media") removeGeneratedMediaItem(entry.id);
  else forgetArtifactFileEntry(entry.id);
};

/** The files as the list shows them now (its folder, filter, search and order): a file opened from it has the others as its neighbours in the viewer. */
let shownRows: readonly FileRow[] = [];

const open = (row: FileRow) => {
  if (row.view) {
    openIndexedView(row.view).catch(() => showToast(translateNow("app.apps.viewOpenFailed")));
    return;
  }
  if (!row.payload) return;
  const files = shownRows.flatMap((shown) => (shown.payload ? [{ payload: shown.payload, title: shown.title, createdAt: shown.createdAt, row: shown }] : []));
  const index = files.findIndex((file) => file.row.key === row.key);
  if (index === -1) openDisplayPayloadTab(row.payload);
  else openInList(files, index);
};

const fileMenuFor = (row: FileRow, driveWritable: boolean, onDeleteDrive: (row: FileRow) => void) =>
  contextMenu(() => {
    const view = row.view;
    const deletable = canDeleteDriveRow(row, driveWritable);
    return [
      [{ label: translateNow("contextMenu.open"), run: () => open(row) }],
      ...(view ? [[{ label: translateNow("app.apps.addToApps"), run: () => void setViewKind(view, "app") }]] : []),
      ...(deletable
        ? [[{ label: translateNow("mobile.common.delete"), run: () => onDeleteDrive(row) }]]
        : row.local
          ? [[{ label: translateNow("contextMenu.removeFromList"), run: () => forget(row) }]]
          : []),
    ];
  });

/** A view's tile: its own icon on the files' quiet frame. */
function ViewThumbnail({ icon, row, width, height }: { icon: string | null; row: boolean; width: number; height: number }) {
  const c = useRn();
  const data = useViewIcon(icon) ?? glyph("apps");
  const radius = row ? 10 : 18;
  return (
    <box w={width} h={height} radius={radius} fill={frameFill(c.text, c.dark)} center shrink={false}>
      <Icon icon={data} size={row ? 22 : Math.round(width * 0.24)} color={c.text} />
    </box>
  );
}

const FileTile = memo(function FileTile({
  row,
  width,
  detail,
  wanted,
  driveWritable,
  onActions,
  onDeleteDrive,
}: {
  row: FileRow;
  width: number;
  detail: string;
  wanted: boolean;
  driveWritable: boolean;
  onActions: (row: FileRow) => void;
  onDeleteDrive: (row: FileRow) => void;
}) {
  const c = useRn();
  const t = useT();
  const hasActions = Boolean(row.view || canDeleteDriveRow(row, driveWritable) || row.local || row.held);
  const menu = useMemo(() => fileMenuFor(row, driveWritable, onDeleteDrive), [driveWritable, onDeleteDrive, row]);
  const thumbDrivePath = row.liveDrive && !row.driveOwner ? row.drivePath : null;
  return (
    <col w={width} shrink={false}>
      <col role="button" label={[row.title, detail].filter(Boolean).join(", ")} focusable w={width} shrink={false} {...PRESS} onPress={() => open(row)} onContextMenu={menu}>
        {row.view ? (
          <ViewThumbnail icon={row.view.icon} row={false} width={width} height={Math.round(width * 1.06)} />
        ) : (
          <FileThumbnail kind={row.thumbnail} drivePath={thumbDrivePath} version={row.createdAt} extension={row.extension} size="tile" width={width} height={Math.round(width * 1.06)} wanted={wanted} />
        )}
      </col>
      <row w={width} mt={10} align="center" gap={4}>
        <col role="button" label={[row.title, detail].filter(Boolean).join(", ")} focusable grow={1} minW={0} {...PRESS} onPress={() => open(row)} onContextMenu={menu}>
          <text {...TILE_TITLE} color={c.text} maxLines={1}>
            {shownName(row)}
          </text>
          <text {...TILE_DETAIL} color={c.textMuted} features="'tnum' 1" maxLines={1}>
            {detail}
          </text>
        </col>
        {hasActions ? (
          <box
            id={`phone-files-more-${safeId(row.key)}`}
            role="button"
            label={t("mobile.activityHub.files.moreActionsLabel", { name: row.title })}
            focusable
            w={28}
            h={28}
            radius={14}
            center
            shrink={false}
            {...PRESS}
            onPress={() => onActions(row)}
          >
            <Icon icon={glyph("ellipsis")} size={16} color={c.textMuted} />
          </box>
        ) : null}
      </row>
    </col>
  );
});

const FileListRow = memo(function FileListRow({
  row,
  detail,
  wanted,
  driveWritable,
  onActions,
  onDeleteDrive,
}: {
  row: FileRow;
  detail: string;
  wanted: boolean;
  driveWritable: boolean;
  onActions: (row: FileRow) => void;
  onDeleteDrive: (row: FileRow) => void;
}) {
  const c = useRn();
  const t = useT();
  const hasActions = Boolean(row.view || canDeleteDriveRow(row, driveWritable) || row.local || row.held);
  const menu = useMemo(() => fileMenuFor(row, driveWritable, onDeleteDrive), [driveWritable, onDeleteDrive, row]);
  const thumbDrivePath = row.liveDrive && !row.driveOwner ? row.drivePath : null;
  return (
    <row w="full" minH={60} py={9} gap={12} align="center">
      <row role="button" label={[row.title, detail].filter(Boolean).join(", ")} focusable grow={1} minW={0} gap={16} align="center" {...PRESS} onPress={() => open(row)} onContextMenu={menu}>
        {row.view ? (
          <ViewThumbnail icon={row.view.icon} row width={ROW_THUMBNAIL.width} height={ROW_THUMBNAIL.height} />
        ) : (
          <FileThumbnail kind={row.thumbnail} drivePath={thumbDrivePath} version={row.createdAt} extension={row.extension} size="row" {...ROW_THUMBNAIL} wanted={wanted} />
        )}
        <col grow={1} minW={0} gap={2}>
          <text {...TEXT.listTitle} color={c.text} maxLines={1}>
            {shownName(row)}
          </text>
          {detail ? (
            <text {...TEXT.listDetail} color={c.textMuted} maxLines={1}>
              {detail}
            </text>
          ) : null}
        </col>
      </row>
      {hasActions ? (
        <box
          id={`phone-files-more-${safeId(row.key)}`}
          role="button"
          label={t("mobile.activityHub.files.moreActionsLabel", { name: row.title })}
          focusable
          w={34}
          h={34}
          radius={radius.full}
          center
          shrink={false}
          {...PRESS}
          onPress={() => onActions(row)}
        >
          <Icon icon={glyph("ellipsis")} size={17} color={c.textMuted} />
        </box>
      ) : null}
    </row>
  );
});

const StorageRow = memo(function StorageRow({ count, onPress }: { count?: number; onPress: () => void }) {
  const c = useRn();
  const t = useT();
  const copies = count === undefined;
  const title = t(copies ? "shell.files.copies.title" : "mobile.activityHub.files.recentlyDeleted");
  return (
    <row
      id={copies ? "phone-files-automatic-copies" : "phone-files-recently-deleted"}
      role="button"
      label={copies ? title : `${title}, ${count}`}
      focusable
      w="full"
      h={46}
      px={14}
      mb={12}
      gap={10}
      align="center"
      radius={14}
      fill={alpha(c.text, c.dark ? 0.08 : 0.045)}
      shrink={false}
      {...PRESS}
      onPress={onPress}
    >
      <Icon icon={glyph(copies ? "cloud" : "trash")} size={17} color={c.textMuted} />
      <text {...TRASH_LINK_TITLE} grow={1} minW={0} color={c.text} maxLines={1}>
        {title}
      </text>
      {!copies ? <text {...TRASH_LINK_COUNT} color={c.textMuted} features="'tnum' 1" shrink={false}>{String(count)}</text> : null}
      <Icon icon={glyph("chevron-right")} size={14} color={c.textMuted} />
    </row>
  );
});

const Item = memo(function Item({
  item,
  index,
  tileWidth,
  driveWritable,
  onOpenFolder,
  onFolderActions,
  onDeleteFolder,
  onFileActions,
  onDeleteDrive,
}: {
  item: ListItem;
  index: number;
  tileWidth: number;
  driveWritable: boolean;
  onOpenFolder: (path: string) => void;
  onFolderActions: (folder: FolderEntry) => void;
  onDeleteFolder: (folder: FolderEntry) => void;
  onFileActions: (row: FileRow) => void;
  onDeleteDrive: (row: FileRow) => void;
}) {
  const c = useRn();
  const wanted = useNearScreen(index);
  switch (item.kind) {
    case "section":
      return (
        <text role="heading" {...SECTION} color={c.textMuted} pt={item.first ? 14 : 30} pb={12} maxLines={1}>
          {item.label}
        </text>
      );
    case "folders":
      return <FolderShelf folders={item.folders} onOpen={onOpenFolder} onActions={onFolderActions} onDelete={onDeleteFolder} />;
    case "tiles":
      return (
        <row gap={TILE_GAP} pb={22}>
          {item.rows.map((row) => (
            <FileTile key={row.key} row={row} width={tileWidth} detail={item.detail(row)} wanted={wanted} driveWritable={driveWritable} onActions={onFileActions} onDeleteDrive={onDeleteDrive} />
          ))}
        </row>
      );
    case "row":
      return <FileListRow row={item.row} detail={item.detail()} wanted={wanted} driveWritable={driveWritable} onActions={onFileActions} onDeleteDrive={onDeleteDrive} />;
  }
});

const SPINNER = `<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="2.4"/><path d="M12 3a9 9 0 0 1 9 9" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>`;

export function FilesPage({ active, bottom }: { active: boolean; bottom: number }) {
  const c = useRn();
  const t = useT();
  const tPlural = useTPlural();
  const session = useCloudConversationSession();
  const accountEpoch = useBackendAccountEpoch();
  const signedIn = session.isCloudConversationReady || Boolean(session.accountUser);
  const local = useFileEntries();
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const driveState = useBackendView("drive.files", session.isCloudConversationReady ? DRIVE_VIEW_ARGS : "skip");
  const trashState = useBackendView("drive.trash", session.isCloudConversationReady ? TRASH_VIEW_ARGS : "skip");
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const [searchFocused, setSearchFocused] = useState(false);
  // Start paging on focus, not after the last keystroke. Keep the ordinary
  // Files list on the recent snapshot until there is a query.
  const listDrive = active && (searchFocused || Boolean(needle));
  const recentDrive = (driveState.value as DriveListing[] | undefined) ?? NO_DRIVE;
  // While searching, the whole Drive (the view holds only its newest files).
  const searchDrive = useSearchDriveFiles(recentDrive, listDrive);
  const drive = needle ? searchDrive : recentDrive;
  const driveReady = session.isCloudConversationReady && driveState.status === "ready";
  const driveWritable = driveReady && online;
  const liveDriveRef = useRef({ writable: driveWritable, drive });
  liveDriveRef.current = { writable: driveWritable, drive };
  const trashCount = trashState.value?.files ?? 0;
  const viewsState = useIndexedViews();
  const indexedViews = viewsState.value ?? NO_VIEWS;
  // Drive files over the plan's per-file limit, listed by the computers holding them.
  const held = useDriveLocalOnlyFiles(session.isCloudConversationReady);
  const rows = useMemo(
    () => fileRows(local, drive, indexedViews.filter((view) => viewKindOf(view) !== "app"), indexedViews, driveReady, held),
    [drive, driveReady, held, indexedViews, local],
  );
  const mode = useFilesViewMode();
  const windowWidth = useWindowSize().w;
  const [measured, setMeasured] = useState<number | null>(null);
  const contentWidth = measured ?? windowWidth - GUTTER * 2;
  const [folder, setFolder] = useState("");
  const [storage, setStorage] = useState<"trash" | "copies" | null>(null);
  const hasCopies = useHasAutomaticCopies(session.isCloudConversationReady && active);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [sortOrder, setSortOrder] = useState<SortOrder>("newest");

  // Reset sub-views if the account/session changes so stale folder/trash views never bleed across accounts.
  useEffect(() => {
    setFolder("");
    setStorage(null);
  }, [accountEpoch]);

  const deleteDriveRow = useCallback(
    (row: FileRow, expectedEpoch = accountEpoch, expectedSubject = readBackendAccountSubject()) => {
      if (!row.liveDrive || !row.drivePath || row.driveOwner) return;
      if (readBackendAccountEpoch() !== expectedEpoch || readBackendAccountSubject() !== expectedSubject) return;
      const latest = liveDriveRef.current;
      if (!latest.writable) {
        showToast({ title: translateNow("mobile.activityHub.files.deleteFailed"), description: translateNow("mobile.activityHub.files.trashStale"), variant: "error" });
        return;
      }
      // Fast-path UX check; the server enforces atomic version matching via `expectedUpdatedAt`.
      const current = latest.drive.find((item) => item.path === row.drivePath);
      if (!current || (row.revision !== null && current.updatedAt !== row.revision)) {
        showToast({ title: translateNow("mobile.activityHub.files.fileChangedBeforeDelete"), variant: "error" });
        return;
      }
      void deleteFromDrive([driveFilePath(row.drivePath)], {
        owner: null,
        epoch: expectedEpoch,
        subject: expectedSubject,
        ...(row.revision !== null ? { expectedUpdatedAt: row.revision } : {}),
      });
    },
    [accountEpoch],
  );

  const deleteFolderByPath = useCallback(
    (path: string, expectedEpoch = accountEpoch, expectedSubject = readBackendAccountSubject()) => {
      if (!liveDriveRef.current.writable) {
        showToast({ title: translateNow("mobile.activityHub.files.deleteFailed"), description: translateNow("mobile.activityHub.files.trashStale"), variant: "error" });
        return;
      }
      if (readBackendAccountEpoch() !== expectedEpoch || readBackendAccountSubject() !== expectedSubject) return;
      void deleteFromDrive([driveFolderPath(path)], { owner: null, epoch: expectedEpoch, subject: expectedSubject });
    },
    [accountEpoch],
  );

  const deleteFolderEntry = useCallback(
    (entry: FolderEntry, expectedEpoch = accountEpoch, expectedSubject = readBackendAccountSubject()) => {
      if (!entry.canDelete || !liveDriveRef.current.writable) return;
      deleteFolderByPath(entry.path, expectedEpoch, expectedSubject);
    },
    [accountEpoch, deleteFolderByPath],
  );

  const openFileActions = useCallback(
    (row: FileRow) => {
      const expectedEpoch = accountEpoch;
      const expectedSubject = readBackendAccountSubject();
      const deletable = canDeleteDriveRow(row, driveWritable);
      if (row.held) {
        // Nothing to delete from here: the sheet says where it is and why, and opens it.
        void phoneSheet({ title: row.title, message: heldReason(t, row.held), actions: [{ id: "open", label: t("contextMenu.open") }], cancel: t("mobile.common.cancel") }).then((picked) => {
          if (picked === "open" && readBackendAccountEpoch() === expectedEpoch && readBackendAccountSubject() === expectedSubject) open(row);
        });
        return;
      }
      const actions: SheetAction[] = [{ id: "open", label: t("contextMenu.open") }];
      if (row.view) actions.push({ id: "add-to-apps", label: t("app.apps.addToApps") });
      if (deletable) actions.push({ id: "delete", label: t("mobile.common.delete") });
      else if (row.local) actions.push({ id: "remove-from-list", label: t("contextMenu.removeFromList") });
      // Anchored to the row's ⋯ (a native menu growing out of it); delete is red inside it.
      void phoneMenu(
        `phone-files-more-${safeId(row.key)}`,
        actions.map((a) => ({ ...a, destructive: a.id === "delete" })),
        t("mobile.common.cancel"),
      ).then((picked) => {
        if (readBackendAccountEpoch() !== expectedEpoch || readBackendAccountSubject() !== expectedSubject) return;
        if (picked === "open") open(row);
        else if (picked === "add-to-apps" && row.view) void setViewKind(row.view, "app");
        else if (picked === "delete") deleteDriveRow(row, expectedEpoch, expectedSubject);
        else if (picked === "remove-from-list") forget(row);
      });
    },
    [accountEpoch, deleteDriveRow, driveWritable, t],
  );

  const openFolderActions = useCallback(
    (entry: FolderEntry) => {
      const expectedEpoch = accountEpoch;
      const expectedSubject = readBackendAccountSubject();
      const deletable = driveWritable && entry.canDelete;
      const actions: SheetAction[] = [{ id: "open", label: t("contextMenu.open") }];
      if (deletable) actions.push({ id: "delete", label: t("mobile.common.delete") });
      void phoneMenu(
        `phone-files-folder-more-${entry.path}`,
        actions.map((a) => ({ ...a, destructive: a.id === "delete" })),
        t("mobile.common.cancel"),
      ).then((picked) => {
        if (readBackendAccountEpoch() !== expectedEpoch || readBackendAccountSubject() !== expectedSubject) return;
        if (picked === "open") setFolder(entry.path);
        else if (picked === "delete") deleteFolderEntry(entry, expectedEpoch, expectedSubject);
      });
    },
    [accountEpoch, deleteFolderEntry, driveWritable, t, tPlural],
  );

  const sources = useMemo(() => (rows.some((row) => row.bucket === "computer") ? (["cloud", "computer"] as const) : (["cloud"] as const)), [rows]);
  const sourceLabel = useCallback(
    (source: SourceFilter) => (source === "all" ? t("mobile.activityHub.files.filterAll") : source === "cloud" ? t("mobile.activityHub.files.sourceCloud") : t("mobile.computer.defaultDeviceLabel")),
    [t],
  );

  const presentTypes = useMemo(() => {
    const present = new Set<FileType>();
    for (const row of rows) present.add(row.type);
    return FILE_TYPES.filter((type) => present.has(type));
  }, [rows]);
  const activeType: TypeFilter = typeFilter !== "all" && presentTypes.includes(typeFilter) ? typeFilter : "all";

  // The list you land on shows the files a person opens; code, logs, archives and the rest are under
  // their type, inside their folder and in search.
  const landing = folder === "" && needle === "" && activeType === "all";
  const holdsBack = useMemo(() => rows.some((row) => !row.everyday), [rows]);
  const searching = needle !== "";
  // What the filters other than search leave; search ranks within it.
  const candidates = useMemo(
    () =>
      rows
        .filter(
        (row) =>
          (!landing || row.everyday) &&
          (!folder || row.inFolder === folder || (searching && `${row.inFolder ?? ""}/`.startsWith(`${folder}/`))) &&
          (sourceFilter === "all" || row.bucket === sourceFilter) &&
          (activeType === "all" || row.type === activeType),
        )
        .sort((a, b) => b.createdAt - a.createdAt),
    [activeType, folder, landing, rows, searching, sourceFilter],
  );
  // Search: every file whose name and folder hold the query first (as before), best placed first,
  // then files whose words all match, then related files (other words, the same kind of file).
  const hits = useFileMatches(candidates, active && !storage ? needle : "");
  const { shown, relatedFrom } = useMemo(() => {
    const order = (list: FileRow[]) => {
      if (sortOrder === "oldest") return list.sort((a, b) => a.createdAt - b.createdAt);
      if (sortOrder === "name") return list.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
      return list.sort((a, b) => b.createdAt - a.createdAt);
    };
    if (!searching) return { shown: order(candidates.slice()), relatedFrom: -1 };
    if (!hits) return { shown: NO_MATCHES, relatedFrom: -1 };
    const matched: FileRow[] = [];
    const related: FileRow[] = [];
    for (const hit of hits) (hit.tier > 0 ? matched : related).push(candidates[hit.index]!);
    // Newest (the default) keeps the ranking; a sort you picked orders each group.
    const ranked = sortOrder === "newest" ? [matched, related] : [order(matched), order(related)];
    return { shown: [...ranked[0]!, ...ranked[1]!], relatedFrom: related.length > 0 ? matched.length : -1 };
  }, [candidates, hits, searching, sortOrder]);
  useEffect(() => {
    shownRows = shown;
  }, [shown]);
  useEffect(
    () => () => {
      shownRows = [];
    },
    [],
  );

  const folders = useMemo(
    () =>
      searching || activeType !== "all"
        ? []
        : folderEntries(sourceFilter === "all" ? rows : rows.filter((row) => row.bucket === sourceFilter), folder).map((entry) => ({
            ...entry,
            canDelete: driveWritable && entry.canDelete,
          })),
    [activeType, driveWritable, folder, searching, rows, sourceFilter],
  );

  const currentFolderRows = useMemo(
    () => (folder ? rows.filter((row) => row.inFolder === folder || `${row.inFolder ?? ""}/`.startsWith(`${folder}/`)) : []),
    [folder, rows],
  );
  const canDeleteCurrentFolder =
    driveWritable &&
    folder !== "" &&
    currentFolderRows.some((row) => canDeleteDriveRow(row, driveWritable)) &&
    currentFolderRows.every((row) => row.liveDrive && !row.driveOwner);

  const columns = columnsFor(contentWidth);
  const tileWidth = Math.floor((contentWidth - TILE_GAP * (columns - 1)) / columns);
  const items = useMemo<ListItem[]>(() => {
    const at = Date.now();
    const out: ListItem[] = [];
    if (folders.length > 0) out.push({ kind: "folders", key: `folders:${folder}`, folders });
    // The list only mounts nearby rows. A broad query can have thousands of
    // matches; don't run locale date/time formatting for every off-screen file.
    const tileDetail = (row: FileRow) => row.held ? heldLabel(t, row.held) : [row.extension.toUpperCase(), fileTime(row.createdAt, at)].filter(Boolean).join(" · ");
    const add = (group: FileRow[]) => {
      if (mode === "list") {
        for (const row of group) {
          out.push({ kind: "row", key: row.key, row, detail: () => [row.extension.toUpperCase(), folder ? null : row.inFolder, row.held ? heldLabel(t, row.held) : fileTime(row.createdAt, at)].filter(Boolean).join(" · ") });
        }
        return;
      }
      for (let index = 0; index < group.length; index += columns) {
        const cells = group.slice(index, index + columns);
        out.push({ kind: "tiles", key: `tiles:${cells[0]!.key}`, rows: cells, detail: tileDetail });
      }
    };
    if (searching) {
      add(relatedFrom < 0 ? shown : shown.slice(0, relatedFrom));
      if (relatedFrom >= 0) {
        out.push({ kind: "section", key: "section:related", label: t("mobile.activityHub.files.related"), first: out.length === 0 });
        add(shown.slice(relatedFrom));
      }
      return out;
    }
    if (sortOrder === "name") {
      add(shown);
      return out;
    }
    let group: FileRow[] = [];
    let previous: string | null = null;
    for (const row of shown) {
      const section = pastSection(row.createdAt, at, t);
      if (section.key !== previous) {
        add(group);
        group = [];
        out.push({ kind: "section", key: `section:${section.key}`, label: section.label, first: out.length === 0 });
        previous = section.key;
      }
      group.push(row);
    }
    add(group);
    return out;
  }, [columns, folder, folders, mode, relatedFrom, searching, shown, sortOrder, t]);

  // Rune virtualizes layout, but React still has to create the children. Feed
  // broad matches to it a page at a time, ahead of the viewport. The viewer
  // continues to have every match, and a new search starts at the first page.
  const [searchLimit, setSearchLimit] = useState(SEARCH_PAGE_ROWS);
  useLayoutEffect(() => setSearchLimit(SEARCH_PAGE_ROWS), [needle, candidates]);
  const onVisible = useCallback((range: { first: number; last: number }) => {
    noteVisible(range);
    if (searching && searchLimit < items.length && range.last >= searchLimit - 10) {
      setSearchLimit(searchLimit + SEARCH_PAGE_ROWS);
    }
  }, [items.length, searchLimit, searching]);
  const visibleItems = searching ? items.slice(0, searchLimit) : items;

  const openFolder = useCallback((path: string) => setFolder(path), []);
  useEffect(
    () =>
      topBarOverride.onReset("files", () => {
        setFolder("");
        setStorage(null);
      }),
    [],
  );
  const allFilesLabel = t("mobile.activityHub.files.filterAll");
  const storageLabel = t(storage === "copies" ? "shell.files.copies.title" : "mobile.activityHub.files.recentlyDeleted");
  useEffect(() => {
    if (storage) {
      return topBarOverride.set("files", {
        title: storageLabel,
        back: { label: allFilesLabel, onPress: () => setStorage(null) },
      });
    }
    if (!folder) return topBarOverride.set("files", null);
    const parent = folder.slice(0, Math.max(0, folder.lastIndexOf("/")));
    topBarOverride.set("files", { title: folder.split("/").pop() ?? folder, back: { label: parent.split("/").pop() || allFilesLabel, onPress: () => setFolder(parent) } });
  }, [allFilesLabel, folder, storage, storageLabel]);
  useEffect(() => () => topBarOverride.set("files", null), []);

  // Each source shows as soon as it arrives: one that is slow or failing never hides the others.
  const loadFailed = (driveState.status === "error" && driveState.value === undefined) || (viewsState.status === "error" && viewsState.value === undefined);
  const hasAnything = rows.length > 0;
  const loading = signedIn && !hasAnything && !loadFailed && (driveState.status === "loading" || viewsState.status === "loading");
  const folderGone = folder !== "" && !loading && !rows.some((row) => `${row.inFolder ?? ""}/`.startsWith(`${folder}/`));
  useEffect(() => {
    if (folderGone) setFolder("");
  }, [folderGone]);
  useEffect(() => filesView.showToggle(!storage && hasAnything), [hasAnything, storage]);

  const typeOptions = useMemo<TypeOption<TypeFilter>[]>(() => [{ value: "all", label: t("mobile.activityHub.files.types.all") }, ...presentTypes.map((type) => ({ value: type, label: type === "views" ? t("app.apps.viewsHeading") : t(`mobile.activityHub.files.types.${type}`) }))], [presentTypes, t]);
  const filtering = needle.length > 0 || sourceFilter !== "all" || activeType !== "all";

  if (storage === "copies") {
    return (
      <AutomaticCopies
        bottom={bottom}
        confirmRemoval={async ({ title, body, confirmLabel }) =>
          (await phoneSheet({ title, message: body, actions: [{ id: "remove", label: confirmLabel }], destructive: "remove", cancel: t("common.cancel"), alert: true })) === "remove"
        }
      />
    );
  }
  if (storage === "trash") {
    return <RecentlyDeletedView state={trashState} active={active} bottom={bottom} />;
  }

  if (!signedIn && !hasAnything) return <EmptyState id="phone-files-empty" motif="files" message={t("mobile.sidebar.signedOutHint")} bottom={bottom} live={active} />;
  if (loading) {
    return (
      <col id="phone-files-loading" grow={1} minH={0} center pb={bottom}>
        <icon svg={SPINNER} name="phone/files-spinner" view={24} size={22} color={c.textMuted} spin={0.8} />
      </col>
    );
  }
  const storageRows = (
    <>
      {hasCopies ? <StorageRow onPress={() => setStorage("copies")} /> : null}
      {trashCount > 0 ? <StorageRow count={trashCount} onPress={() => setStorage("trash")} /> : null}
    </>
  );
  if (!hasAnything) {
    return (
      <col id="phone-files-empty-wrap" grow={1} minH={0} w="full">
        {hasCopies || trashCount > 0 ? (
          <col px={GUTTER} pt={10} shrink={false}>{storageRows}</col>
        ) : null}
        <EmptyState id="phone-files-empty" motif="files" message={t(loadFailed ? "mobile.activityHub.files.loadFailed" : "mobile.activityHub.files.empty")} bottom={bottom} live={active} />
      </col>
    );
  }

  return (
    <col id="phone-files" grow={1} minH={0} w="full">
      <col id="phone-files-scroll" scrollY grow={1} minH={0} px={GUTTER} pb={SEARCH_STACK_HEIGHT + bottom + 28} onSize={(size) => setMeasured((w) => (w !== null && Math.abs(w - (size.w - GUTTER * 2)) < 0.5 ? w : size.w - GUTTER * 2))}>
        {folder === "" && (presentTypes.length > 1 || holdsBack) ? <TypeStrip options={typeOptions} value={activeType} onChange={setTypeFilter} /> : null}
        {folder === "" && !filtering ? storageRows : null}
        {canDeleteCurrentFolder ? (
          <row id="phone-files-folder-bar" w="full" justify="end" pt={4} pb={8} shrink={false}>
            <box
              id="phone-files-folder-actions"
              role="button"
              label={t("mobile.activityHub.files.moreActionsLabel", { name: folder.split("/").pop() ?? folder })}
              focusable
              w={34}
              h={34}
              radius={radius.full}
              fill={c.pill}
              center
              {...PRESS}
              onPress={() =>
                void phoneMenu("phone-files-folder-actions", [{ id: "delete", label: t("mobile.activityHub.files.deleteFolder"), destructive: true }], t("mobile.common.cancel")).then((picked) => {
                  if (picked === "delete") deleteFolderByPath(folder);
                })
              }
            >
              <Icon icon={glyph("ellipsis")} size={17} color={c.text} />
            </box>
          </row>
        ) : null}
        {loadFailed ? (
          <text id="phone-files-load-failed" {...EMPTY_FILTERED} color={c.textMuted} pt={4} pb={8}>
            {t("mobile.activityHub.files.loadFailed")}
          </text>
        ) : null}
        {(searching && !hits) || (items.length === 0 && landing && holdsBack) ? null : items.length === 0 ? (
          <text {...EMPTY_FILTERED} color={c.textMuted} textAlign="center" py={48}>
            {filtering ? t("mobile.activityHub.files.emptyFiltered") : t("mobile.activityHub.files.empty")}
          </text>
        ) : (
          <list key={`${mode}:${columns}:${folder}`} w="full" estimate={mode === "grid" ? Math.round(tileWidth * 1.06) + 71 : 78} overscan={[2, 4]} growth={false} onVisibleRows={onVisible}>
            {visibleItems.map((item, index) => (
              <col key={item.key} id={`phone-files-item-${item.key}`} w="full">
                <Item
                  item={item}
                  index={index}
                  tileWidth={tileWidth}
                  driveWritable={driveWritable}
                  onOpenFolder={openFolder}
                  onFolderActions={openFolderActions}
                  onDeleteFolder={deleteFolderEntry}
                  onFileActions={openFileActions}
                  onDeleteDrive={deleteDriveRow}
                />
              </col>
            ))}
          </list>
        )}
      </col>
      <SearchStack active={active} bottom={bottom} query={query} onQuery={setQuery} onFocus={setSearchFocused} sources={sources} source={sourceFilter} onSource={setSourceFilter} sort={sortOrder} onSort={setSortOrder} sourceLabel={sourceLabel} />
    </col>
  );
}
