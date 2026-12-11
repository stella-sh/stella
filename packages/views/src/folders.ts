// Folders a view works in (`stella.pickFolder()`, `stella.folders()` and a folder's own methods), shared by every
// host. A folder is a capability: the view names files only by paths inside the folder the user picked for it,
// and each host resolves those paths under that folder alone (no absolute paths, no `..`, no way out through a
// link). This module is what every host agrees on: the operations, their limits, what crosses into the view,
// and how a path the view hands over is read, before the host touches anything.
import { VIEW_FILE_LIMITS } from "./picked-files";

export const FOLDER_LIMITS = {
  /** Entries one `list` returns unless the view asks for fewer or more. */
  listDefault: 5_000,
  /** Most entries one `list` returns (a recursive scan of a big photo library). */
  listMax: 50_000,
  /** How deep a recursive `list` goes. */
  depth: 32,
  /** `readText` / `readBytes` and bytes handed to `writeBytes`, as they cross into and out of the view. */
  readBytes: VIEW_FILE_LIMITS.readBytes,
  /** Folders one view keeps (the oldest grant goes first). */
  grantsPerView: 16,
  /** Longest path, in characters, a view may name. */
  pathChars: 4_096,
} as const;

/** What a folder's `folder` call can do: `call("folder", [folderId, op, ...args])`. */
export const FOLDER_OPS = ["list", "stat", "readText", "readBytes", "file", "writeText", "writeBytes", "mkdir", "move", "copy", "remove"] as const;
export type FolderOp = (typeof FOLDER_OPS)[number];
export const isFolderOp = (op: unknown): op is FolderOp => typeof op === "string" && (FOLDER_OPS as readonly string[]).includes(op);

/** A folder as it crosses into the view; the runtime adds its methods. */
export type FolderReply = { id: string; name: string; path?: string };

/** One file or folder inside a picked folder. `path` is relative to the folder, with "/" between names. */
export type FolderEntry = {
  name: string;
  path: string;
  kind: "file" | "folder";
  size: number;
  /** Last change, epoch ms. */
  modified: number;
  /** Creation time where the system keeps one, epoch ms. */
  created?: number;
  /** The MIME type its name implies ("" when unknown); folders have none. */
  type: string;
};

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

/**
 * A path the view named, as the names inside the folder it walks through ([] is the folder itself). Both "/" and
 * "\\" separate names, a leading separator still means the folder's own root, and "." and empty names are skipped.
 * Throws for anything that could name a place outside the folder: "..", a drive or device name, control
 * characters, and on Windows the characters and names it reads specially (streams, devices, trailing dots).
 */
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

/** The view's form of a path: names joined by "/". */
export const folderPath = (segments: readonly string[]): string => segments.join("/");
