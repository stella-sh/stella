import type { IndexedView } from "@stella/contracts/backend/view-index";
import type { DisplayTabPayload } from "@stella/contracts/desktop/display-payload";
import { conversationViewRelPath, viewDataPath } from "@stella/views/paths";
import type { FileEntry } from "@/features/workspace-display/files-index";
import { cloudDriveEntry } from "@/features/workspace-display/derive-conversation-files";
import { chatAttachmentDisplayName } from "@stella/contracts/chat-attachments";
import type { DriveLocalOnlyEntry } from "@/features/cloud/drive-local-only";
import { FILE_CATEGORIES, fileKinds, folderOfPath, type FileCategory } from "@stella/contracts/file-categories";

// packages/mobile's FilesPage model: what a file is called and what type it is, where it came
// from, which Drive folder holds it, and the sections and tile rows the page lays out. The account's
// views (all but the ones kept in Apps) are rows of their own that open live, in place of their
// Drive copies' source and data files.

export type SortOrder = "newest" | "oldest" | "name";
export type SourceFilter = "all" | "cloud" | "computer";
export type FileType = "views" | FileCategory;
export type TypeFilter = "all" | FileType;
export type ThumbnailKind = "image" | "video" | "audio" | "html" | "document" | "text" | "none";

export const FILE_TYPES: readonly FileType[] = ["views", ...FILE_CATEGORIES];

const THUMBNAIL_KINDS: Record<string, ThumbnailKind> = {};
const kinds = (kind: ThumbnailKind, list: string) => {
  for (const ext of list.split(" ")) THUMBNAIL_KINDS[ext] = kind;
};
kinds("image", "png jpg jpeg gif webp bmp svg heic heif avif tif tiff");
kinds("video", "mp4 mov m4v webm");
kinds("audio", "mp3 wav m4a aac flac ogg oga opus weba");
kinds("html", "html htm");
kinds("text", "md markdown txt csv tsv json yaml yml toml xml css scss sql js mjs cjs ts tsx jsx py rb go rs java kt swift c h cc cpp hpp cs php sh zsh bash lua dart log");
kinds("document", "pdf doc docx xls xlsx ppt pptx");

export const fileExtension = (name: string): string => /\.([A-Za-z0-9]{1,8})$/.exec(name.split(/[?#]/)[0] ?? "")?.[1]?.toLowerCase() ?? "";

export type DriveListing = { path: string; name: string; sizeBytes: number; contentType: string; updatedAt: number };

export type FileRow = {
  key: string;
  title: string;
  extension: string;
  type: FileType;
  /**
   * Shown in the list you land on (contracts/file-categories.ts, shared with desktop and web):
   * pictures, video, audio, documents, pages and views. Code, data, logs, archives and programs
   * are under their type, in their folder and in search.
   */
  everyday: boolean;
  thumbnail: ThumbnailKind;
  bucket: Exclude<SourceFilter, "all">;
  /** The file's Drive path, when it is in the Drive (thumbnails and folders come from it). */
  drivePath: string | null;
  /** The paired computer owner if this Drive file lives on a paired computer; null for the account's own Drive. */
  driveOwner: string | null;
  /** True only when this row comes directly from the live account-owned `drive.files` view. */
  liveDrive: boolean;
  /** Live Drive revision (`updatedAt`), used to guard against deleting a file replaced after selection. */
  revision: number | null;
  /** The Drive folder holding it ("" at the top of the Drive), or null outside the Drive. */
  inFolder: string | null;
  createdAt: number;
  /** What opens it, for a file (null for a view). */
  payload: DisplayTabPayload | null;
  /** The desktop Files list's entry it came from, for its "Remove from list". */
  local: FileEntry | null;
  /** The view it is, when it is one (it opens from the view index, not as a file). */
  view: IndexedView | null;
  /**
   * A Drive file over the plan's per-file limit: it never uploaded and stays on the computer named, which streams it
   * while it's on (it opens as a Drive file; the server answers why when it can't).
   */
  held: DriveLocalOnlyEntry | null;
};

const payloadType = (payload: DisplayTabPayload): FileCategory => {
  switch (payload.kind) {
    case "media":
      if (payload.asset.kind === "image") return "images";
      if (payload.asset.kind === "video") return "videos";
      if (payload.asset.kind === "audio") return "audio";
      return "other";
    case "markdown":
    case "office":
    case "pdf":
    case "file-artifact":
      return "documents";
    case "canvas-html":
    case "url":
      return "pages";
    case "source-diff":
      return "code";
    default:
      return "other";
  }
};

const folderOf = (drivePath: string): string => drivePath.slice(0, Math.max(0, drivePath.lastIndexOf("/")));

const row = (
  key: string,
  title: string,
  path: string,
  drivePath: string | null,
  driveOwner: string | null,
  liveDrive: boolean,
  revision: number | null,
  createdAt: number,
  payload: DisplayTabPayload,
  local: FileEntry | null,
): FileRow => {
  const extension = fileExtension(path) || fileExtension(title);
  return {
    key,
    title,
    extension,
    // Settled with the other rows in `fileRows` (plain text depends on its folder).
    type: payloadType(payload),
    everyday: true,
    thumbnail: liveDrive && drivePath && !driveOwner ? (THUMBNAIL_KINDS[extension] ?? "none") : "none",
    bucket: drivePath && !driveOwner ? "cloud" : "computer",
    drivePath,
    driveOwner,
    liveDrive,
    revision,
    inFolder: drivePath ? folderOf(drivePath) : null,
    createdAt,
    payload,
    local,
    view: null,
    held: null,
  };
};

const viewRow = (view: IndexedView): FileRow => ({
  key: `view:${view.id}`,
  title: view.title,
  extension: "",
  type: "views",
  everyday: true,
  thumbnail: "none",
  bucket: "cloud",
  drivePath: null,
  driveOwner: null,
  liveDrive: false,
  revision: null,
  inFolder: null,
  createdAt: view.updatedAt,
  payload: null,
  local: null,
  view,
  held: null,
});

const samePath = (path: string): string => path.replace(/\\/gu, "/");

/**
 * Every file that is an indexed view's own source or data: the path the index has for it (a
 * computer's or the Drive's, flat legacy paths included) and the Drive copy the cloud keeps at
 * `outputs/views/<conversation>/<slug>.view.tsx`, each with its `.data.json`. Exact paths only, so
 * an archive of views elsewhere in the Drive stays an ordinary file.
 */
const viewFilePaths = (views: readonly IndexedView[]): Set<string> => {
  const paths = new Set<string>();
  for (const view of views) {
    const drive = view.conversationId.trim() ? conversationViewRelPath(view.conversationId.trim(), view.slug) : `outputs/views/${view.slug}.view.tsx`;
    for (const file of [view.filePath, drive]) {
      if (!file) continue;
      paths.add(samePath(file));
      paths.add(samePath(viewDataPath(file)));
    }
  }
  return paths;
};

/**
 * FilesSection's entries (the conversation's own files, and the Drive's) as the page's rows, with
 * `views` (the ones listed here) as rows of their own. The source and data files of any view the
 * account indexes (`indexed`, Apps' included), in the Drive or on this device, are left out: they
 * open as the view.
 */
export function fileRows(
  local: readonly FileEntry[],
  drive: readonly DriveListing[],
  views: readonly IndexedView[] = [],
  indexed: readonly IndexedView[] = [],
  liveDriveReady = false,
  held: readonly DriveLocalOnlyEntry[] = [],
): FileRow[] {
  const inDrive = new Set(drive.map((file) => file.path));
  const heldPaths = new Set(held.map((file) => file.path));
  const rows: FileRow[] = views.map(viewRow);
  const viewFiles = viewFilePaths(indexed);
  const isIndexedCopy = (path: string | null | undefined): boolean => Boolean(path) && viewFiles.has(samePath(path!));
  for (const entry of local) {
    const cloud = entry.payload?.cloudDrivePath;
    const owner = entry.payload?.cloudDriveOwner ?? null;
    // Account Drive files come authoritatively from `drive.files`; never resurface deleted Drive artifacts as ghosts.
    if (cloud && !owner && (inDrive.has(cloud) || heldPaths.has(cloud) || liveDriveReady)) continue;
    if (isIndexedCopy(entry.filePath) || isIndexedCopy(cloud)) continue;
    rows.push(row(`local:${entry.id}`, entry.title, entry.filePath ?? "", cloud ?? null, owner, false, null, entry.createdAt, entry.payload, entry));
  }
  for (const file of drive) {
    if (isIndexedCopy(file.path)) continue;
    const entry = cloudDriveEntry({ path: file.path, name: file.name, sizeBytes: file.sizeBytes, contentType: file.contentType }, file.updatedAt);
    const payload = { ...entry.payload, cloudDrivePath: file.path } as DisplayTabPayload;
    // A chat upload by the name it was attached with, not its stored one ("1f0f19f4-photo.png").
    rows.push(row(`drive:${file.path}`, chatAttachmentDisplayName(file.path, file.name), file.path, file.path, null, true, file.updatedAt, file.updatedAt, payload, null));
  }
  for (const file of held) {
    // Listed in the Drive after all (the limit was raised and it uploaded): the Drive's row stands.
    if (inDrive.has(file.path) || isIndexedCopy(file.path)) continue;
    const entry = cloudDriveEntry({ path: file.path, name: file.name, sizeBytes: file.sizeBytes, contentType: file.contentType }, file.modifiedAt);
    const payload = { ...entry.payload, cloudDrivePath: file.path } as DisplayTabPayload;
    const heldRow = row(`held:${file.path}`, file.name, file.path, file.path, null, false, null, file.modifiedAt, payload, null);
    // It is on that computer, not in the cloud.
    heldRow.bucket = "computer";
    heldRow.held = file;
    rows.push(heldRow);
  }
  const contentTypes = new Map([...held, ...drive].map((file) => [file.path, file.contentType]));
  const files = rows.filter((r) => !r.view);
  const kinds = fileKinds(
    files.map((r) => {
      const path = r.drivePath ?? r.local?.filePath ?? "";
      return {
        name: path || r.title,
        folder: r.inFolder ?? (isComputerPath(path) ? folderOfPath(path) : null),
        contentType: r.drivePath ? (contentTypes.get(r.drivePath) ?? null) : null,
        fallback: r.type as FileCategory,
      };
    }),
  );
  files.forEach((r, index) => {
    r.type = kinds[index]!.category;
    r.everyday = kinds[index]!.everyday;
  });
  return rows;
}

const isComputerPath = (path: string): boolean => path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path);

/** A file's name without its extension, as the tiles and rows show it. */
export const shownName = (row: { title: string; extension: string }): string => {
  const suffix = `.${row.extension}`;
  return row.extension && row.title.length > suffix.length && row.title.toLowerCase().endsWith(suffix) ? row.title.slice(0, -suffix.length) : row.title;
};

export type FolderPeek = { key: string; extension: string; kind: ThumbnailKind; drivePath: string; version: number };
export type FolderEntry = { path: string; name: string; count: number; canDelete: boolean; peeks: FolderPeek[] };

const PEEK_ORDER: ThumbnailKind[] = ["image", "video", "text", "html", "document", "audio", "none"];

/** The folders directly inside `parent`, newest first, each with up to three files to fan on its tile. */
export function folderEntries(rows: readonly FileRow[], parent: string): FolderEntry[] {
  const prefix = parent ? `${parent}/` : "";
  const byPath = new Map<string, FileRow[]>();
  for (const row of rows) {
    if (!row.inFolder || !`${row.inFolder}/`.startsWith(prefix)) continue;
    const name = row.inFolder.slice(prefix.length).split("/")[0];
    if (!name) continue;
    const path = `${prefix}${name}`;
    const held = byPath.get(path);
    if (held) held.push(row);
    else byPath.set(path, [row]);
  }
  return [...byPath]
    .map(([path, held]) => ({
      path,
      name: path.slice(prefix.length),
      count: held.length,
      canDelete: held.some((r) => r.liveDrive && !r.driveOwner) && held.every((r) => r.liveDrive && !r.driveOwner),
      newest: Math.max(...held.map((row) => row.createdAt)),
      peeks: [...held]
        .sort((a, b) => Number(b.everyday) - Number(a.everyday) || PEEK_ORDER.indexOf(a.thumbnail) - PEEK_ORDER.indexOf(b.thumbnail) || b.createdAt - a.createdAt)
        .slice(0, 3)
        .reverse()
        .map((r) => ({
          key: r.key,
          extension: r.extension,
          kind: r.thumbnail,
          drivePath: r.liveDrive && !r.driveOwner && r.drivePath ? r.drivePath : "",
          version: r.createdAt,
        })),
    }))
    .sort((a, b) => b.newest - a.newest)
    .map(({ path, name, count, canDelete, peeks }) => ({ path, name, count, canDelete, peeks }));
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

const DAY_MS = 24 * 60 * 60_000;
const startOfDay = (ms: number) => {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

/** packages/mobile's list-sections `pastSection`: Today, Yesterday, a weekday, Earlier this month, then months. */
export function pastSection(ms: number, now: number, t: Translate): { key: string; label: string } {
  if (ms <= 0) return { key: "other", label: t("mobile.activityHub.files.types.other") };
  const offset = Math.round((startOfDay(ms) - startOfDay(now)) / DAY_MS);
  if (offset >= 0) return { key: "today", label: t("mobile.activityHub.time.today") };
  if (offset === -1) return { key: "yesterday", label: t("mobile.activityHub.time.yesterday") };
  if (offset > -7) return { key: `day:${offset}`, label: new Date(ms).toLocaleDateString(undefined, { weekday: "long" }) };
  const date = new Date(ms);
  const today = new Date(now);
  const sameYear = date.getFullYear() === today.getFullYear();
  if (sameYear && date.getMonth() === today.getMonth()) return { key: "month:current", label: t("mobile.activityHub.time.earlierThisMonth") };
  return { key: `month:${date.getFullYear()}-${date.getMonth()}`, label: date.toLocaleDateString(undefined, { month: "long", ...(sameYear ? {} : { year: "numeric" }) }) };
}

const timeOfDay = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** A file's time under its name: the time today, weekday and time this week, else the date. */
export function fileTime(ms: number, now: number): string {
  if (ms <= 0) return "";
  const date = new Date(ms);
  if (now - ms < 6 * DAY_MS) {
    return date.toDateString() === new Date(now).toDateString() ? timeOfDay(ms) : `${date.toLocaleDateString(undefined, { weekday: "short" })} ${timeOfDay(ms)}`;
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}

export const TILE_MIN = 150;
export const TILE_MAX_COLUMNS = 5;
export const TILE_GAP = 18;

export const columnsFor = (width: number): number => Math.min(TILE_MAX_COLUMNS, Math.max(2, Math.floor((width + TILE_GAP) / (TILE_MIN + TILE_GAP))));
