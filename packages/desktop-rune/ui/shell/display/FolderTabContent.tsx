import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DisplayFolderListing } from "@stella/contracts/desktop/desktop-types";
import { translateNow, useT } from "@/shared/i18n";
import { contextMenu, type MenuItem } from "../../chat/context-menu";
import { driveLinkTarget } from "@stella/contracts/cloud-world-paths";
import { fileMenu } from "@/platform/context-menu";
import { openWithMenuItem } from "@/shared/lib/open-with";
import { moveInDrive, renameInDrive } from "@/features/cloud/drive-move";
import { RenameField } from "@/features/cloud/RenameField";
import { deleteFromDrive, onDriveTrashChange } from "@/features/cloud/drive-trash";
import { extensionOf, kindForPath } from "@/features/workspace-display/path-to-viewer";
import { openLocalPathOrExplain } from "@/features/chat/lib/open-local-path";
import { DisplayTabIcon } from "../../features/workspace-display/icons";
import { EmptyState, Icon, Icons } from "../../kit";
import { derive, fixed, look, mixOklch, useTokens, type Tokens, fontSize, radius } from "../../theme";
import { PreviewProblem } from "./preview-states";
import { listDriveFolder } from "@/features/cloud/drive-folder";
import { folderKeepPath, keepMenuItem, setDriveKept, useDriveKeep, useDriveKeepView } from "@/features/cloud/drive-keep";
import { KeepStateMark, LocalOnlyMark, localOnlyTitle } from "@/features/cloud/DriveKeepMark";
import { useDriveLocalOnlyFile } from "@/features/cloud/drive-local-only";
import { cloudDriveEntry } from "@/features/workspace-display/derive-conversation-files";
import { openConversationFile } from "@/features/cloud/use-cloud-drive-open";
import { driveSaveMenuItem } from "@/features/cloud/drive-save";
import { PENDING_THUMB, pngAspect, useDriveMirrorPath, useDriveThumbnailState, useLocalThumbnailState, type StripThumbKind, type ThumbState } from "../workspace-stage/strip-thumbnails";

const FOLDER_ROW_H = 36;
const FOLDER_OVERSCAN = 20;
const FOLDER_HYSTERESIS = 6;
const FOLDER_VIRTUALIZE_THRESHOLD = 100;
const FOLDER_NAME_LOOK = look(fontSize.sm, 400);
const FOLDER_SIZE_LOOK = look(fontSize.xs, 400);
const FOLDER_PAD_X = 18;
const ROW_THUMB = 28;
/** Grid tiles: the chat's media tile (176 × 132, 4:3) as the narrowest a column may get. */
const TILE_MIN_W = 176;
const TILE_ASPECT = 0.75;
const GRID_GAP = 12;
const GRID_ROW_GAP = 16;
const TILE_CAPTION_GAP = 7;
const TILE_CAPTION_H = Math.ceil(fontSize.xs * 1.3);
const GRID_MAX_COLUMNS = 8;
const GRID_INITIAL_ROWS = 6;
const GRID_BUFFER_ROWS = 3;
const TILE_NAME_LOOK = look(fontSize.xs, 500, { lh: 1.3 });
const TILE_SIZE_LOOK = look(fontSize.xs, 400, { lh: 1.3 });
/** Pictures the engine draws straight from a local file and Drive's thumbnailer makes stills of. */
const PICTURE_EXTS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);

const RENAME_KEYS = ["F2"];

const folderLook = (t: Tokens) =>
  derive(t, "folder-tab", (k) => ({
    dropFill: mixOklch(k.c.interactive, 14, "transparent"),
    rowHover: mixOklch(k.c.foreground, 5, "transparent"),
    backHover: mixOklch(k.c.foreground, 6, "transparent"),
    tileHover: mixOklch(k.c.foreground, 6, "transparent"),
  }));
const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

const nameOf = (folderPath: string): string => folderPath.split(/[\\/]/).filter(Boolean).pop() ?? folderPath;

type LoadState = { status: "loading" } | { status: "ready"; listing: DisplayFolderListing } | { status: "failed"; error: string };

type FolderEntry = DisplayFolderListing["entries"][number];

/** Where a folder's files come from: this computer's disk, or Stella Drive (thumbnails only for the account's own Drive). */
type ThumbSource = { drive: boolean; thumbs: boolean; owner: string | null };

const thumbKindOf = (entry: FolderEntry, source: ThumbSource): StripThumbKind | null => {
  if (!source.thumbs || entry.kind === "directory") return null;
  const kind = kindForPath(entry.path);
  if (kind === "image") return PICTURE_EXTS.has(extensionOf(entry.path) ?? "") ? "image" : null;
  return kind === "video" || kind === "pdf" ? kind : null;
};

const fileIcon = (entry: FolderEntry) => kindForPath(entry.path) ?? "download";

function Subtitle({ children }: { children: string }) {
  const t = useTokens();
  return (
    <text {...look(fontSize.sm, 400, { lh: 1.4 })} pt={2} color={t.c.textWeak} nowrap truncate>
      {children}
    </text>
  );
}

const NO_THUMB: ThumbState = { url: null, done: true };

/**
 * A file's still as it stands; `done` with no `url` means none is coming (the tile shows the file's icon).
 * A Drive file this computer has synced is drawn from its copy on disk, as a local file is; others are fetched.
 */
const useEntryThumb = (kind: StripThumbKind | null, entry: FolderEntry, drive: boolean): ThumbState => {
  const mirror = useDriveMirrorPath(kind && drive ? entry.path : null, entry.sizeBytes);
  const localPath = drive ? (mirror ?? "") : entry.path;
  const local = useLocalThumbnailState(kind ?? "image", localPath, kind !== null && localPath !== "");
  const remote = useDriveThumbnailState(kind ?? "image", entry.path, kind !== null && drive && mirror === null);
  if (!kind) return NO_THUMB;
  if (!drive) return local;
  if (mirror === undefined) return PENDING_THUMB;
  return mirror ? local : remote;
};

/** A still cover-cropped to `w` × `h`; a PDF's first page runs across from the top. */
function EntryThumb({ kind, url, w, h }: { kind: StripThumbKind; url: string; w: number; h: number }) {
  if (kind === "pdf") {
    const aspect = pngAspect(url);
    return (
      <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={fixed.page.light} clip={0} inert>
        {aspect && aspect > h / w ? <image src={url} w={w} h={Math.round(w * aspect)} /> : <image src={url} fit="cover" w={w} h={h} />}
      </box>
    );
  }
  return (
    <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} inert>
      <image src={url} fit="cover" w={w} h={h} />
    </box>
  );
}

function PlayBadge({ size }: { size: number }) {
  return (
    <box absolute={{ right: size / 4, bottom: size / 4 }} w={size} h={size} radius={radius.full} center fill={fixed.shade(0.55)} inert>
      <Icon icon={Icons.stella.Play} size={Math.round(size * 0.55)} color={fixed.white} />
    </box>
  );
}

/** The path "Keep on this computer" uses for an entry (a folder's ends in "/"). */
const keepPathOf = (entry: FolderEntry): string => (entry.kind === "directory" ? folderKeepPath(entry.path) : entry.path);

type Drag = { phase: "start" | "move" | "end"; x: number; y: number };

/** Renaming and moving a folder's entries: the account's own Drive only. */
type EntryEdits = {
  renaming: string | null;
  dragging: string | null;
  dropOn: string | null;
  onRename: (entry: FolderEntry) => void;
  onRenamed: (entry: FolderEntry, name: string | null) => void;
  onDrag: (entry: FolderEntry, drag: Drag) => void;
  place: (path: string, rect: Rect | null) => void;
};
type Rect = { x: number; y: number; w: number; h: number };

const useEntryMenu = (entry: FolderEntry, source: ThumbSource, onOpen: (entry: FolderEntry) => void, onDelete?: (entry: FolderEntry) => void, keepOn = false, edits?: EntryEdits) => {
  const onRename = edits?.onRename;
  const onPress = useCallback(() => onOpen(entry), [entry, onOpen]);
  const remove = useCallback(() => onDelete?.(entry), [entry, onDelete]);
  const keep = useDriveKeepView();
  const keepRef = useRef(keep);
  keepRef.current = keep;
  const onContextMenu = useMemo(() => {
    const saving = source.drive && entry.kind !== "directory";
    if (!source.drive && entry.kind !== "directory") return contextMenu(fileMenu(entry.path, { open: onPress, image: kindForPath(entry.path) === "image" }));
    if (!onDelete && !keepOn && !saving) return undefined;
    return contextMenu(async () => {
      const keeping = keepOn ? keepMenuItem(keepRef.current, keepPathOf(entry)) : null;
      const openWith = saving && source.owner === null ? await openWithMenuItem(driveLinkTarget(entry.path)) : null;
      const opening: MenuItem[] = [{ label: translateNow("contextMenu.open"), run: onPress }];
      if (openWith) opening.push(openWith);
      if (saving) opening.push(driveSaveMenuItem(entry.path, source.owner));
      return [
        opening,
        ...(onRename ? [[{ label: translateNow("contextMenu.rename"), run: () => onRename(entry) }]] : []),
        ...(keeping ? [[keeping]] : []),
        ...(onDelete ? [[{ label: translateNow("shell.display.folder.delete"), run: remove }]] : []),
      ];
    });
  }, [entry, keepOn, onDelete, onPress, onRename, remove, source.drive, source.owner]);
  return { onPress, remove, onContextMenu, keepState: keepOn ? keep.get(keepPathOf(entry)) : undefined };
};

/** The mark of a Drive file too large for the plan: which computer it is on, and why. */
const HeldMark = memo(function HeldMark({ entry, source, size }: { entry: FolderEntry; source: ThumbSource; size?: number }) {
  const tr = useT();
  const held = useDriveLocalOnlyFile(source.drive && source.owner === null && entry.kind !== "directory" ? entry.path : null);
  if (!held) return null;
  const where = held.here ? tr("shell.files.localOnlyHereMeta") : tr("shell.files.localOnlyMeta", { device: held.deviceName || tr("shell.files.localOnlyDevice") });
  return <LocalOnlyMark label={`${where}. ${localOnlyTitle(tr, held)}`} {...(size ? { size } : {})} />;
});

const FolderRow = memo(function FolderRow({ entry, source, slot, keepOn, onOpen, onDelete, edits }: { entry: FolderEntry; source: ThumbSource; slot: boolean; keepOn?: boolean; onOpen: (entry: FolderEntry) => void; onDelete?: (entry: FolderEntry) => void; edits?: EntryEdits }) {
  const t = useTokens();
  const tr = useT();
  const l = folderLook(t);
  const { onPress, remove, onContextMenu, keepState } = useEntryMenu(entry, source, onOpen, onDelete, keepOn, edits);
  const renaming = edits?.renaming === entry.path;
  const kind = thumbKindOf(entry, source);
  const thumb = useEntryThumb(kind, entry, source.drive);
  const pictured = kind !== null && !(thumb.done && !thumb.url);
  const icon = entry.kind === "directory" ? <Icon icon={Icons.stella.Folder} size={18} color={t.c.textMuted} /> : <DisplayTabIcon kind={fileIcon(entry)} size={18} color={t.c.textMuted} />;
  return (
    <row
      align="center"
      w="full"
      h={FOLDER_ROW_H}
      shrink={false}
      radius={radius.md}
      fill={edits?.dropOn === entry.path ? l.dropFill : undefined}
      opacity={edits?.dragging === entry.path ? 0.5 : undefined}
      hover={l.rowHover}
      hoverGroup
      onContextMenu={onContextMenu}
      onLayout={edits ? (rect) => edits.place(entry.path, rect) : undefined}
    >
      <row role="button" label={entry.name} title={entry.path} focusable align="center" gap={10} grow={1} minW={0} h="full" px={slot ? 4 : 8} radius={radius.md} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.md }} onPress={renaming ? undefined : onPress} onDrag={edits && !renaming ? (drag) => edits.onDrag(entry, drag) : undefined} keys={edits ? RENAME_KEYS : undefined} onKey={edits ? () => edits.onRename(entry) : undefined}>
        {slot ? (
          <box w={ROW_THUMB} h={ROW_THUMB} shrink={false} center radius={radius.sm} clip={radius.sm} fill={pictured ? t.c.surfaceInset : undefined}>
            {!pictured ? icon : kind && thumb.url ? <EntryThumb kind={kind} url={thumb.url} w={ROW_THUMB} h={ROW_THUMB} /> : null}
            {pictured ? <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius.sm} border={t.c.panelSurfaceBorder} inert /> : null}
          </box>
        ) : (
          <row shrink={false}>{icon}</row>
        )}
        {renaming ? (
          <RenameField name={entry.name} folder={entry.kind === "directory"} text={FOLDER_NAME_LOOK} onDone={(name) => edits?.onRenamed(entry, name)} />
        ) : (
          <text {...FOLDER_NAME_LOOK} grow={1} minW={0} color={t.c.textStrong} nowrap truncate>
            {entry.name}
          </text>
        )}
        <KeepStateMark state={keepState} folder={entry.kind === "directory"} />
        <HeldMark entry={entry} source={source} />
        <text {...FOLDER_SIZE_LOOK} shrink={false} features="'tnum' 1" color={t.c.textWeak}>
          {entry.kind === "directory" ? "" : formatSize(entry.sizeBytes)}
        </text>
      </row>
      {onDelete ? (
        <box role="button" label={tr("shell.display.folder.deleteName", { name: entry.name })} title={tr("shell.display.folder.delete")} focusable w={24} h={24} mr={6} shrink={false} center radius={radius.sm} hoverOpacity={[0, 1]} hover={l.backHover} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.sm }} onPress={remove}>
          <Icon icon={Icons.stella.Trash2} size={14} strokeWidth={1.8} color={t.c.textMuted} />
        </box>
      ) : null}
    </row>
  );
});

/** One file as a tile: its still (or its icon and extension) over its name and size, as the chat's media tiles. */
const FolderTile = memo(function FolderTile({ entry, source, w, h, keepOn, onOpen, onDelete, edits }: { entry: FolderEntry; source: ThumbSource; w: number; h: number; keepOn?: boolean; onOpen: (entry: FolderEntry) => void; onDelete?: (entry: FolderEntry) => void; edits?: EntryEdits }) {
  const t = useTokens();
  const tr = useT();
  const l = folderLook(t);
  const { onPress, remove, onContextMenu, keepState } = useEntryMenu(entry, source, onOpen, onDelete, keepOn, edits);
  const renaming = edits?.renaming === entry.path;
  const kind = thumbKindOf(entry, source);
  const thumb = useEntryThumb(kind, entry, source.drive);
  const ext = (extensionOf(entry.path) ?? "").toUpperCase();
  return (
    <col w={w} shrink={false} hoverGroup opacity={edits?.dragging === entry.path ? 0.5 : undefined} onContextMenu={onContextMenu} onLayout={edits ? (rect) => edits.place(entry.path, rect) : undefined}>
      <col role="button" label={entry.name} title={entry.path} focusable w={w} gap={TILE_CAPTION_GAP} cursor="pointer" radius={radius.lg} focusRing={{ width: 2, offset: 2, color: t.c.ring, radius: radius.lg }} onPress={renaming ? undefined : onPress} onDrag={edits && !renaming ? (drag) => edits.onDrag(entry, drag) : undefined} keys={edits ? RENAME_KEYS : undefined} onKey={edits ? () => edits.onRename(entry) : undefined}>
        <box w={w} h={h} radius={radius.lg} clip={radius.lg} fill={t.c.surfaceInset}>
          {kind && thumb.url ? (
            <EntryThumb kind={kind} url={thumb.url} w={w} h={h} />
          ) : kind && !thumb.done ? null : (
            <col absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} center gap={6} inert>
              <DisplayTabIcon kind={fileIcon(entry)} size={22} color={t.c.textWeak} />
              {ext.length > 0 && ext.length <= 5 ? (
                <text size={fontSize["2xs"]} weight={600} tracking={0.34} lineHeight={fontSize["2xs"]} color={t.c.textWeak}>
                  {ext}
                </text>
              ) : null}
            </col>
          )}
          {kind === "video" ? <PlayBadge size={20} /> : null}
          <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} fill={l.tileHover} hoverOpacity={[0, 1]} inert />
          <box absolute={{ left: 0, top: 0, right: 0, bottom: 0 }} radius={radius.lg} border={t.c.panelSurfaceBorder} inert />
        </box>
        <row w={w} h={TILE_CAPTION_H} gap={8} align="center" minW={0}>
          {renaming ? (
            <RenameField name={entry.name} folder={false} text={TILE_NAME_LOOK} onDone={(name) => edits?.onRenamed(entry, name)} />
          ) : (
            <text {...TILE_NAME_LOOK} grow={1} minW={0} color={t.c.textStrong} nowrap truncate="middle">
              {entry.name}
            </text>
          )}
          <KeepStateMark state={keepState} size={12} />
          <HeldMark entry={entry} source={source} size={12} />
          <text {...TILE_SIZE_LOOK} shrink={false} features="'tnum' 1" color={t.c.textWeak}>
            {formatSize(entry.sizeBytes)}
          </text>
        </row>
      </col>
      {onDelete ? (
        <box absolute={{ right: 6, top: 6 }} role="button" label={tr("shell.display.folder.deleteName", { name: entry.name })} title={tr("shell.display.folder.delete")} focusable w={26} h={26} center radius={radius.full} fill={fixed.shade(0.55)} hoverOpacity={[0, 1]} focusRing={{ width: 2, offset: 0, color: t.c.ring, radius: radius.full }} onPress={remove}>
          <Icon icon={Icons.stella.Trash2} size={13} strokeWidth={1.8} color={fixed.white} />
        </box>
      ) : null}
    </col>
  );
});

/**
 * A folder of mostly pictures, videos and PDFs as a grid of tiles. Rows are an engine `<list>`;
 * only rows near the viewport hold real tiles, so a thumbnail is asked for once its row comes
 * near, and every row keeps its final height from the start (nothing moves as stills arrive).
 */
function FolderGrid({ entries, width, source, keepOn, onOpen, onDelete, edits }: { entries: readonly FolderEntry[]; width: number; source: ThumbSource; keepOn?: boolean; onOpen: (entry: FolderEntry) => void; onDelete?: (entry: FolderEntry) => void; edits?: EntryEdits }) {
  const t = useTokens();
  const columns = Math.max(2, Math.min(GRID_MAX_COLUMNS, Math.floor((width + GRID_GAP) / (TILE_MIN_W + GRID_GAP))));
  const tileW = Math.max(1, Math.floor((width - GRID_GAP * (columns - 1)) / columns));
  const tileH = Math.round(tileW * TILE_ASPECT);
  const rowH = tileH + TILE_CAPTION_GAP + TILE_CAPTION_H;
  const rowCount = Math.ceil(entries.length / columns);
  const [range, setRange] = useState({ first: 0, end: GRID_INITIAL_ROWS });
  const reveal = useCallback(
    ({ first, last }: { first: number; last: number }) => {
      setRange((cur) => {
        const coversStart = cur.first === 0 || first - cur.first >= GRID_BUFFER_ROWS / 2;
        const coversEnd = cur.end >= rowCount || cur.end - last > GRID_BUFFER_ROWS / 2;
        if (coversStart && coversEnd && first >= cur.first && last < cur.end) return cur;
        return { first: Math.max(0, first - GRID_BUFFER_ROWS), end: Math.min(rowCount, last + 1 + GRID_BUFFER_ROWS) };
      });
    },
    [rowCount],
  );
  const rows: ReactNode[] = [];
  for (let index = 0; index < rowCount; index += 1) {
    const pb = index + 1 < rowCount ? GRID_ROW_GAP : 0;
    const slice = entries.slice(index * columns, index * columns + columns);
    if (index >= range.first && index < range.end) {
      rows.push(
        <row key={index} w="full" gap={GRID_GAP} pb={pb} align="start">
          {slice.map((entry) => (
            <FolderTile key={entry.path} entry={entry} source={source} w={tileW} h={tileH} keepOn={keepOn} onOpen={onOpen} onDelete={onDelete} edits={edits} />
          ))}
        </row>,
      );
    } else {
      rows.push(
        <row key={index} w="full" h={rowH + pb} gap={GRID_GAP} align="start" inert>
          {slice.map((entry) => (
            <box key={entry.path} w={tileW} h={tileH} shrink={false} radius={radius.lg} fill={t.c.surfaceInset} />
          ))}
        </row>,
      );
    }
  }
  return (
    <list role="list" w="full" estimate={rowH + GRID_ROW_GAP} overscan={[1, 2]} growth={false} onVisibleRows={reveal}>
      {rows}
    </list>
  );
}
/** Keeps the open Drive folder on this computer (its files now and ones added later), or lets it go back to the cloud. */
const FolderKeepToggle = memo(function FolderKeepToggle({ folder, kept, keptBy, pending }: { folder: string; kept: boolean; keptBy: string | null; pending: boolean }) {
  const tk = useTokens();
  const t = useT();
  const l = folderLook(tk);
  const inherited = keptBy !== null;
  const label = kept ? (pending ? t("shell.display.folder.keep.downloading") : t("shell.display.folder.keep.kept")) : t("shell.display.folder.keep.keep");
  const title = inherited
    ? t("shell.display.folder.keep.keptWith", { name: nameOf(keptBy) })
    : kept
      ? t("shell.display.folder.keep.releaseHint")
      : t("shell.display.folder.keep.keepHint");
  return (
    <row
      id="folder-tab-keep"
      role="button"
      label={label}
      title={title}
      focusable={!inherited}
      shrink={false}
      align="center"
      gap={6}
      h={28}
      px={10}
      radius={radius.md}
      border={tk.c.borderWeak}
      hover={inherited ? undefined : l.backHover}
      focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.md }}
      onPress={inherited ? undefined : () => void setDriveKept([folderKeepPath(folder)], !kept)}
    >
      <Icon icon={kept ? Icons.stella.CheckCircle2 : Icons.stella.Download} size={14} strokeWidth={2} color={kept ? tk.c.textStrong : tk.c.textMuted} />
      <text {...look(fontSize.sm, 500)} color={kept ? tk.c.textStrong : tk.c.textBase} nowrap>
        {label}
      </text>
    </row>
  );
});

export const FolderTabContent = ({ folderPath, drive }: { folderPath: string; drive?: { owner: string | null } }) => {
  const t = useT();
  const tk = useTokens();
  const l = folderLook(tk);
  const [trail, setTrail] = useState<string[]>([folderPath]);
  const current = trail[trail.length - 1] ?? folderPath;
  const [state, setState] = useState<LoadState>({ status: "loading" });
  /** The folder `state` lists: reading it again keeps its rows and scroll place meanwhile. */
  const listed = useRef<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [range, setRange] = useState(() => ({ start: 0, end: 64 }));
  const [width, setWidth] = useState(0);
  const onSize = useCallback((size: { w: number }) => setWidth(Math.max(0, size.w - FOLDER_PAD_X * 2)), []);

  useEffect(() => {
    setTrail([folderPath]);
  }, [folderPath]);
  const inDrive = drive !== undefined;
  const owner = drive?.owner ?? null;
  const canDelete = inDrive && owner === null;
  const source = useMemo<ThumbSource>(() => ({ drive: inDrive, thumbs: !inDrive || owner === null, owner }), [inDrive, owner]);

  useEffect(() => (inDrive ? onDriveTrashChange(() => setAttempt((value) => value + 1)) : undefined), [inDrive]);

  const deleteEntry = useCallback((entry: FolderEntry) => {
    void deleteFromDrive([entry.kind === "directory" ? `${entry.path}/` : entry.path]);
  }, []);
  const onDelete = canDelete ? deleteEntry : undefined;

  const parent = trail.length > 1 ? trail[trail.length - 2]! : null;
  const places = useRef(new Map<string, Rect>());
  const frame = useRef<Rect | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ entry: FolderEntry; x: number; y: number; over: string | null } | null>(null);
  useEffect(() => {
    places.current.clear();
    setRenaming(null);
    setDrag(null);
  }, [current]);
  const targets = useMemo(
    () => new Set([...(parent !== null ? [parent] : []), ...(state.status === "ready" ? state.listing.entries.filter((e) => e.kind === "directory").map((e) => e.path) : [])]),
    [parent, state],
  );
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const onDrag = useCallback((entry: FolderEntry, at: Drag) => {
    const from = places.current.get(entry.path);
    // A drag's point is in the dragged element's own box.
    const x = at.x + (from?.x ?? 0);
    const y = at.y + (from?.y ?? 0);
    let over: string | null = null;
    for (const [path, r] of places.current) {
      if (path !== entry.path && targetsRef.current.has(path) && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) over = path;
    }
    if (at.phase !== "end") {
      setDrag({ entry, x, y, over });
      return;
    }
    setDrag(null);
    if (over !== null) void moveInDrive(entry, over);
  }, []);
  const onRenamed = useCallback((entry: FolderEntry, name: string | null) => {
    setRenaming(null);
    if (name !== null) void renameInDrive(entry, name);
  }, []);
  const place = useCallback((path: string, rect: Rect | null) => {
    if (rect) places.current.set(path, rect);
    else places.current.delete(path);
  }, []);
  const onRename = useCallback((entry: FolderEntry) => setRenaming(entry.path), []);
  const dragging = drag?.entry.path ?? null;
  const dropOn = drag?.over ?? null;
  const edits = useMemo<EntryEdits | undefined>(
    () => (canDelete ? { renaming, dragging, dropOn, onRename, onRenamed, onDrag, place } : undefined),
    [canDelete, dragging, dropOn, onDrag, onRename, onRenamed, place, renaming],
  );

  useEffect(() => {
    let cancelled = false;
    const place = `${inDrive}:${owner}:${current}`;
    if (listed.current !== place) {
      setState({ status: "loading" });
      setRange({ start: 0, end: 64 });
    }
    const list = inDrive ? (path: string) => listDriveFolder(path, owner) : window.desktop?.display?.listFolder;
    if (!list) {
      setState({ status: "failed", error: t("shell.display.folder.failedBody") });
      return;
    }
    list(current)
      .then((listing) => {
        if (cancelled) return;
        listed.current = place;
        setState({ status: "ready", listing });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        listed.current = null;
        const message = error instanceof Error ? error.message : String(error);
        setState({ status: "failed", error: message.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "") });
      });
    return () => {
      cancelled = true;
    };
  }, [current, attempt, t, inDrive, owner]);

  const openEntry = useCallback((entry: FolderEntry) => {
    if (entry.kind === "directory") {
      setTrail((previous) => [...previous, entry.path]);
      return;
    }
    if (inDrive) {
      void openConversationFile(cloudDriveEntry({ path: entry.path, name: entry.name, sizeBytes: entry.sizeBytes, contentType: "application/octet-stream" }, entry.modifiedAt, owner));
      return;
    }
    openLocalPathOrExplain(entry.path);
  }, [inDrive, owner]);

  const goUp = useCallback(() => {
    setTrail((previous) => (previous.length > 1 ? previous.slice(0, -1) : previous));
  }, []);

  const entries = state.status === "ready" ? state.listing.entries : null;
  // "Keep on this computer" is for the account's own Drive, which this computer syncs.
  const keepable = inDrive && owner === null;
  const keepPaths = useMemo(
    () => (keepable ? [folderKeepPath(current), ...(entries ?? []).map((entry) => (entry.kind === "directory" ? folderKeepPath(entry.path) : entry.path))] : []),
    [current, entries, keepable],
  );
  const keep = useDriveKeep(keepPaths, keepable);
  const keepOn = keepable && keep.onDemand;
  const folderKeep = keepOn ? keep.get(folderKeepPath(current)) : undefined;
  // A folder that is mostly pictures, videos and PDFs shows as a grid of tiles (subfolders stay rows
  // above it); any other folder stays a list, with a small still beside each file that has one.
  const layout = useMemo(() => {
    if (!entries) return { grid: false, slot: false, directories: [] as FolderEntry[], files: [] as FolderEntry[] };
    const directories = entries.filter((entry) => entry.kind === "directory");
    const files = entries.filter((entry) => entry.kind !== "directory");
    const visual = files.reduce((count, entry) => count + (thumbKindOf(entry, source) ? 1 : 0), 0);
    return { grid: visual > 0 && visual * 2 >= files.length, slot: visual > 0, directories, files };
  }, [entries, source]);
  const entryCount = entries?.length ?? 0;
  const virtualized = !layout.grid && entryCount > FOLDER_VIRTUALIZE_THRESHOLD;

  const onScroll = useCallback(
    (pos: { y: number; viewport: [number, number] }) => {
      if (!virtualized) return;
      const viewH = pos.viewport[1] > 0 ? pos.viewport[1] : 640;
      const listY = Math.max(0, pos.y - 72);
      const visStart = Math.max(0, Math.floor(listY / FOLDER_ROW_H));
      const visEnd = Math.min(entryCount, visStart + Math.ceil(viewH / FOLDER_ROW_H) + 1);
      setRange((prev) => {
        const curEnd = Math.min(Math.max(prev.end, Math.min(entryCount, 64)), entryCount);
        const ok =
          (prev.start === 0 || visStart >= prev.start + FOLDER_HYSTERESIS) &&
          (curEnd >= entryCount || visEnd <= curEnd - FOLDER_HYSTERESIS);
        if (ok) return prev;
        return {
          start: Math.max(0, visStart - FOLDER_OVERSCAN),
          end: Math.min(entryCount, visEnd + FOLDER_OVERSCAN),
        };
      });
    },
    [entryCount, virtualized],
  );

  const header = (
    <row id="folder-tab-header" shrink={false} align="center" gap={10} minW={0}>
      {trail.length > 1 ? (
        <box id="folder-tab-back" role="button" label={t("shell.display.folder.back")} title={t("shell.display.folder.back")} focusable w={28} h={28} shrink={false} radius={radius.md} align="center" justify="center" hover={l.backHover} hoverColor={tk.c.textStrong} focusRing={{ width: 2, offset: 0, color: tk.c.ring, radius: radius.md }} fill={parent !== null && dropOn === parent ? l.dropFill : undefined} onLayout={edits && parent !== null ? (rect) => place(parent, rect) : undefined} onPress={goUp}>
          <Icon icon={Icons.stella.ChevronLeft} size={16} color={tk.c.textMuted} />
        </box>
      ) : (
        <row shrink={false}>
          <Icon icon={Icons.stella.Folder} size={18} color={tk.c.textMuted} />
        </row>
      )}
      <col minW={0} grow={1}>
        <text role="heading" {...look(fontSize.lg, 600, { em: -0.01 })} color={tk.c.textStrong} nowrap truncate title={current}>
          {nameOf(current)}
        </text>
        <Subtitle>{state.status === "ready" && state.listing.deviceName ? t("shell.display.folder.onDevice", { device: state.listing.deviceName }) : inDrive ? `Stella Drive / ${current}` : current}</Subtitle>
      </col>
      {keepOn ? <FolderKeepToggle folder={current} kept={Boolean(folderKeep?.kept)} keptBy={folderKeep?.keptBy ?? null} pending={Boolean(folderKeep?.kept && folderKeep.local === false)} /> : null}
    </row>
  );

  const renderRows = (entries: readonly FolderEntry[]) => {
    if (!virtualized) {
      return entries.map((entry) => <FolderRow key={entry.path} entry={entry} source={source} slot={layout.slot} keepOn={keepOn} onOpen={openEntry} onDelete={onDelete} edits={edits} />);
    }
    const start = Math.min(range.start, entries.length);
    const end = Math.min(Math.max(range.end, Math.min(entries.length, 64)), entries.length);
    const visible = [];
    for (let i = start; i < end; i += 1) {
      const entry = entries[i]!;
      visible.push(<FolderRow key={entry.path} entry={entry} source={source} slot={layout.slot} keepOn={keepOn} onOpen={openEntry} onDelete={onDelete} edits={edits} />);
    }
    return (
      <>
        {start > 0 ? <box h={start * FOLDER_ROW_H} shrink={false} /> : null}
        {visible}
        {end < entries.length ? <box h={(entries.length - end) * FOLDER_ROW_H} shrink={false} /> : null}
      </>
    );
  };

  const body =
    state.status === "failed" ? (
      <PreviewProblem title={t("shell.display.folder.failedTitle")} error={state.error} onRetry={() => setAttempt((value) => value + 1)} />
    ) : state.status === "loading" ? (
      <Subtitle>{t("common.loading")}</Subtitle>
    ) : (
      <>
        {state.listing.entries.length === 0 ? (
          <EmptyState id="folder-empty" motif="files" size="compact" title={t("shell.display.folder.emptyTitle")} />
        ) : layout.grid ? (
          <col shrink={false} gap={layout.directories.length > 0 ? 14 : 0}>
            {layout.directories.length > 0 ? (
              <col role="list" shrink={false}>
                {layout.directories.map((entry) => (
                  <FolderRow key={entry.path} entry={entry} source={source} slot={false} keepOn={keepOn} onOpen={openEntry} onDelete={onDelete} edits={edits} />
                ))}
              </col>
            ) : null}
            {width > 0 ? <FolderGrid entries={layout.files} width={width} source={source} keepOn={keepOn} onOpen={openEntry} onDelete={onDelete} edits={edits} /> : null}
          </col>
        ) : (
          <col role="list" shrink={false}>
            {renderRows(state.listing.entries)}
          </col>
        )}
        {state.listing.truncated ? <Subtitle>{t("shell.display.folder.truncated", { count: state.listing.entries.length })}</Subtitle> : null}
      </>
    );

  return (
    <col h="full" minH={0} onLayout={edits ? (rect) => void (frame.current = rect) : undefined}>
      <col id="folder-tab" h="full" gap={14} pt={22} px={FOLDER_PAD_X} pb={28} scrollY onSize={onSize} onScroll={virtualized ? onScroll : undefined}>
        {header}
        {body}
      </col>
      {drag && frame.current ? (
        <row absolute={{ left: drag.x - frame.current.x + 12, top: drag.y - frame.current.y + 8 }} raise={50} inert align="center" gap={8} h={30} maxW={260} px={10} radius={radius.md} fill={tk.c.background} border={tk.c.border} shadows={tk.shadow.md}>
          {drag.entry.kind === "directory" ? <Icon icon={Icons.stella.Folder} size={16} color={tk.c.textMuted} /> : <DisplayTabIcon kind={fileIcon(drag.entry)} size={16} color={tk.c.textMuted} />}
          <text {...FOLDER_NAME_LOOK} minW={0} color={tk.c.textStrong} nowrap truncate>
            {drag.entry.name}
          </text>
        </row>
      ) : null}
    </col>
  );
};
