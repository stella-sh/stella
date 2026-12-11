// The Drive tool's `list`, shared by the tool on desktop and in cloud tasks (drive.ts) and the cloud
// orchestrator's and pi tasks' tool (cloud-drive-tool.ts): one call is one page, and a page that has
// more after it returns a cursor, so a whole-drive listing is a handful of calls, not one per folder.
import type { DriveFile } from "@stella/contracts/backend/drive";
import { userFacingDriveFiles } from "@stella/contracts/drive-hidden-paths";
import { compareCodePoints } from "@stella/contracts/drive-list-range";

export type DriveListArgs = { prefix?: string; limit: number; after?: string; order?: "path" };
export type DriveListPage = { files: DriveFile[]; more?: boolean };

const NEWEST_DEFAULT_LIMIT = 50;
const PAGE_DEFAULT_LIMIT = 500;
const MAX_LIMIT = 500;
/** Rows past this many characters wait for the next page, so a host that cuts long results keeps the cursor. */
const TEXT_BUDGET = 40_000;

type Cursor = { prefix?: string; after: string };

// base64url: one unquoted token ([A-Za-z0-9_-]), so code that pulls it out of the text with a simple pattern gets it whole.
const encodeCursor = (cursor: Cursor): string => {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(cursor))) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};

const decodeCursor = (raw: string): Cursor | null => {
  try {
    const binary = atob(raw.replaceAll("-", "+").replaceAll("_", "/"));
    const value = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))) as Partial<Cursor>;
    if (typeof value.after !== "string" || !value.after) return null;
    if (value.prefix !== undefined && typeof value.prefix !== "string") return null;
    return value.prefix ? { prefix: value.prefix, after: value.after } : { after: value.after };
  } catch {
    return null;
  }
};

const day = (ms: number): string => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "?");

const describe = (file: DriveFile): string =>
  `${file.path} | ${file.sizeBytes} B | ${file.contentType} | upd ${day(file.updatedAt)} | cr ${day(file.createdAt)} | ${file.source}`;

export type DriveListOutcome =
  | { ok: true; text: string; details: { files: DriveFile[]; cursor?: string } }
  | { ok: false; error: string };

export const runDriveList = async (
  input: Record<string, unknown>,
  list: (args: DriveListArgs) => Promise<DriveListPage>,
): Promise<DriveListOutcome> => {
  const rawCursor = typeof input.cursor === "string" ? input.cursor.trim() : "";
  const cursor = rawCursor ? decodeCursor(rawCursor) : null;
  if (rawCursor && !cursor) return { ok: false, error: "That list cursor isn't valid: pass the cursor a list page returned, unchanged." };
  const prefix = cursor
    ? cursor.prefix
    : typeof input.prefix === "string" && input.prefix.trim().replace(/^[/\\]+$/, "")
      ? input.prefix.trim()
      : undefined;
  // A folder, a later page or `all` reads in path order and pages; the bare listing stays newest first.
  const paged = Boolean(cursor) || Boolean(prefix) || input.all === true;
  const requested = Number(input.limit);
  const limit = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1), MAX_LIMIT)
    : paged
      ? PAGE_DEFAULT_LIMIT
      : NEWEST_DEFAULT_LIMIT;
  const page = await list({
    ...(prefix ? { prefix } : {}),
    limit,
    ...(cursor ? { after: cursor.after } : {}),
    ...(paged ? { order: "path" as const } : {}),
  });
  // A backend too old to page the whole drive answers newest first: say so rather than look finished.
  const inPathOrder =
    page.files.every((file, index, all) => index === 0 || compareCodePoints(all[index - 1]!.path, file.path) < 0) &&
    (!cursor || page.files.every((file) => compareCodePoints(file.path, cursor.after) > 0));
  if (paged && !inPathOrder) {
    return { ok: false, error: "This Stella backend can't page the whole drive yet: list it folder by folder with prefix instead." };
  }
  const visible = userFacingDriveFiles(page.files, prefix);
  const files: DriveFile[] = [];
  const rows: string[] = [];
  let used = 0;
  for (const file of visible) {
    const row = `- ${describe(file)}`;
    if (paged && files.length > 0 && used + row.length + 1 > TEXT_BUDGET) break;
    files.push(file);
    rows.push(row);
    used += row.length + 1;
  }
  const cut = files.length < visible.length;
  const last = cut ? files.at(-1)?.path : page.files.at(-1)?.path;
  const next = paged && (cut || page.more === true) && last ? encodeCursor({ ...(prefix ? { prefix } : {}), after: last }) : undefined;
  const where = prefix ? ` under ${prefix}` : "";
  if (files.length === 0 && !next) {
    return {
      ok: true,
      text: cursor ? `No more files in the user's drive${where}.` : prefix ? `No files in the user's drive under ${prefix}.` : "The user's drive is empty.",
      details: { files: [] },
    };
  }
  return {
    ok: true,
    text: [
      `${files.length} file(s) in the user's drive${where}${paged ? " (path order, everything in subfolders included)" : " (newest first)"}${next ? ", and more follow (see the last line)" : ""} — path | size | type | updated (UTC) | created (UTC) | source:`,
      ...rows,
      next
        ? `More files follow. For the next page, list again with this (it keeps the same folder):\ncursor: ${next}`
        : paged
          ? "That is the last of them."
          : "For every file, page with all: true (path order, up to 500 a page).",
    ].join("\n"),
    details: { files, ...(next ? { cursor: next } : {}) },
  };
};
