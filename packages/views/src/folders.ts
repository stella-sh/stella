import { VIEW_FILE_LIMITS } from "./picked-files";

export const FOLDER_LIMITS = {
  listDefault: 5_000,
  listMax: 50_000,
  depth: 32,
  readBytes: VIEW_FILE_LIMITS.readBytes,
  grantsPerView: 16,
  pathChars: 4_096,
  /** Paths one `remove([...])` takes. */
  removeBatch: 1_000,
} as const;

export const FOLDER_OPS = ["list", "stat", "readText", "readBytes", "file", "writeText", "writeBytes", "mkdir", "move", "copy", "remove", "removeMany"] as const;
export type FolderOp = (typeof FOLDER_OPS)[number];
export const isFolderOp = (op: unknown): op is FolderOp => typeof op === "string" && (FOLDER_OPS as readonly string[]).includes(op);

export type FolderReply = { id: string; name: string; path?: string };

export type FolderEntry = {
  name: string;
  path: string;
  kind: "file" | "folder";
  size: number;
  modified: number;
  created?: number;
  type: string;
  /** A link (symlink) to another entry inside the folder: `size`, `modified` and `kind` are what it leads to. */
  link?: boolean;
};

/** One path of `remove([...])`. `noTrash`: it can't go to the Trash or Recycle Bin (another drive, a USB stick or network drive, or too big), so it was left where it is. */
export type FolderRemoveResult = { path: string; ok: true } | { path: string; ok: false; error: string; noTrash?: boolean };

export type FolderListOptions = { recursive?: boolean; max?: number; hidden?: boolean };

export const folderListOptions = (raw: unknown): { recursive: boolean; max: number; hidden: boolean } => {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const max = Number(o.max);
  return {
    recursive: o.recursive === true,
    max: Number.isFinite(max) && max >= 1 ? Math.min(FOLDER_LIMITS.listMax, Math.floor(max)) : FOLDER_LIMITS.listDefault,
    hidden: o.hidden === true,
  };
};

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/u;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/iu;
const WINDOWS_BAD = /[<>:"|?*]/u;

export function folderSegments(input: unknown, options: { windows: boolean; allowRoot?: boolean }): string[] {
  if (typeof input !== "string") throw new Error("A path in a folder is a string, such as \"photos/2024/beach.jpg\"");
  if (input.length > FOLDER_LIMITS.pathChars) throw new Error("That path is too long");
  if (CONTROL.test(input)) throw new Error("A path can't hold control characters");
  if (/^[a-z]:/iu.test(input) || input.startsWith("\\\\") || input.startsWith("//")) throw new Error(`"${input}" is outside the folder: paths are relative to it`);
  const segments: string[] = [];
  for (const name of input.split(/[\\/]+/u)) {
    if (name === "" || name === ".") continue;
    if (name === "..") throw new Error(`"${input}" leaves the folder: ".." isn't allowed`);
    if (options.windows) {
      if (WINDOWS_BAD.test(name)) throw new Error(`"${name}" has a character Windows doesn't allow in names`);
      if (WINDOWS_RESERVED.test(name) || /[. ]$/u.test(name)) throw new Error(`"${name}" isn't a name Windows allows`);
    }
    segments.push(name);
  }
  if (!segments.length && !options.allowRoot) throw new Error("Name a file or folder inside the folder, not the folder itself");
  return segments;
}

export const folderPath = (segments: readonly string[]): string => segments.join("/");
