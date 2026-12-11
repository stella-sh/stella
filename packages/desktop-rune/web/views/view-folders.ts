// Folders for Stella Views in a browser that can open them (Chromium's File System Access API): the user picks a
// folder for the view and the view reaches only inside it, through the handles the browser gives (which can't
// name anything outside the picked folder; @stella/views/folders refuses ".." and absolute paths before that).
// The page keeps a view's folders until it reloads. A browser has no Trash: `remove` deletes.
import { FOLDER_LIMITS, folderListOptions, folderPath, folderSegments, isFolderOp, type FolderEntry, type FolderReply } from "@stella/views/folders";
import { VIEW_FILE_LIMITS, base64Size, base64ToBytes, bytesToBase64, fileContentOf, fileTypeOf, pickOptionsOf } from "@stella/views/picked-files";
import type { ViewCapabilities, ViewCallContext } from "@stella/views/session";
import type { BrowserFileStore } from "./view-files";

type Dir = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
  move?: never;
};
type Movable = FileSystemHandle & { move?: (dir: FileSystemDirectoryHandle, name: string) => Promise<void> };
type Grant = { id: string; name: string; handle: Dir; at: number };

const picker = () => (globalThis as { showDirectoryPicker?: (o?: { mode?: string }) => Promise<Dir> }).showDirectoryPicker;
/** Entries one `list` call may look at, and that one `copy` may make. */
const LIST_VISITS = 200_000;
const COPY_ENTRIES = 20_000;
const UNSUPPORTED = "This browser can't open folders for a view: use Stella on a computer, or Chrome or Edge";

const isNotFound = (e: unknown) => (e as DOMException)?.name === "NotFoundError";
const isMismatch = (e: unknown) => (e as DOMException)?.name === "TypeMismatchError";

export function browserFolderCapabilities(store: BrowserFileStore): ViewCapabilities {
  const grants = new Map<string, Grant[]>();
  const grantOf = (context: ViewCallContext, id: unknown): Grant => {
    const grant = grants.get(context.viewId)?.find((g) => g.id === id);
    if (!grant) throw new Error("That folder isn't open in this page anymore: pick it again with stella.pickFolder()");
    return grant;
  };

  /** The folder holding `segments`' last name, made on the way when `create`. */
  const parentOf = async (grant: Grant, segments: string[], create: boolean): Promise<Dir> => {
    let dir = grant.handle;
    for (const name of segments.slice(0, -1)) {
      try {
        dir = (await dir.getDirectoryHandle(name, { create })) as Dir;
      } catch (error) {
        if (isNotFound(error)) throw new Error(`Nothing is at "${folderPath(segments)}" in the folder`);
        if (isMismatch(error)) throw new Error(`"${name}" in "${folderPath(segments)}" is a file, not a folder`);
        throw error;
      }
    }
    return dir;
  };
  /** What's at `segments`, or null. */
  const handleAt = async (grant: Grant, segments: string[]): Promise<{ parent: Dir | null; handle: FileSystemHandle } | null> => {
    if (!segments.length) return { parent: null, handle: grant.handle };
    let parent: Dir;
    try {
      parent = await parentOf(grant, segments, false);
    } catch {
      return null;
    }
    const name = segments[segments.length - 1]!;
    try {
      return { parent, handle: await parent.getFileHandle(name) };
    } catch (error) {
      if (!isMismatch(error) && !isNotFound(error)) throw error;
    }
    try {
      return { parent, handle: await parent.getDirectoryHandle(name) };
    } catch (error) {
      if (isNotFound(error) || isMismatch(error)) return null;
      throw error;
    }
  };
  const fileAt = async (grant: Grant, segments: string[]): Promise<File> => {
    const found = await handleAt(grant, segments);
    if (!found) throw new Error(`Nothing is at "${folderPath(segments)}" in the folder`);
    if (found.handle.kind !== "file") throw new Error(`"${folderPath(segments)}" is a folder, not a file`);
    return await (found.handle as FileSystemFileHandle).getFile();
  };
  const entryOf = async (handle: FileSystemHandle, rel: string): Promise<FolderEntry> => {
    if (handle.kind === "directory") return { name: handle.name, path: rel, kind: "folder", size: 0, modified: 0, type: "" };
    const file = await (handle as FileSystemFileHandle).getFile();
    return { name: handle.name, path: rel, kind: "file", size: file.size, modified: file.lastModified, type: fileTypeOf(handle.name, file.type) };
  };
  const segs = (raw: unknown, allowRoot = false) => folderSegments(raw, { windows: false, allowRoot });

  const writeFile = async (grant: Grant, segments: string[], body: Blob): Promise<FolderEntry> => {
    const parent = await parentOf(grant, segments, true);
    const name = segments[segments.length - 1]!;
    let handle: FileSystemFileHandle;
    try {
      handle = await parent.getFileHandle(name, { create: true });
    } catch (error) {
      if (isMismatch(error)) throw new Error(`"${folderPath(segments)}" is a folder`);
      throw error;
    }
    const writable = await handle.createWritable();
    await writable.write(body);
    await writable.close();
    return await entryOf(handle, folderPath(segments));
  };
  const copyInto = async (handle: FileSystemHandle, dir: Dir, name: string, budget: { entries: number }): Promise<void> => {
    if (++budget.entries > COPY_ENTRIES) throw new Error(`A copy can make up to ${COPY_ENTRIES} files and folders`);
    if (handle.kind === "file") {
      const target = await dir.getFileHandle(name, { create: true });
      const writable = await target.createWritable();
      await writable.write(await (handle as FileSystemFileHandle).getFile());
      await writable.close();
      return;
    }
    const sub = (await dir.getDirectoryHandle(name, { create: true })) as Dir;
    for await (const [child, h] of (handle as Dir).entries()) await copyInto(h, sub, child, budget);
  };

  return {
    pickFolder: async (_args, context) => {
      const pick = picker();
      if (!pick) throw new Error(UNSUPPORTED);
      let handle: Dir;
      try {
        handle = await pick({ mode: "readwrite" });
      } catch (error) {
        if ((error as DOMException)?.name === "AbortError") return null;
        throw error;
      }
      const list = grants.get(context.viewId) ?? [];
      for (const g of list) if (await g.handle.isSameEntry(handle)) return { id: g.id, name: g.name } satisfies FolderReply;
      const grant: Grant = { id: `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, name: handle.name, handle, at: Date.now() };
      grants.set(context.viewId, [grant, ...list].slice(0, FOLDER_LIMITS.grantsPerView));
      return { id: grant.id, name: grant.name } satisfies FolderReply;
    },
    folders: async (_args, context) => (grants.get(context.viewId) ?? []).map((g) => ({ id: g.id, name: g.name }) satisfies FolderReply),
    folder: async ([id, op, a, b, c], context) => {
      if (!isFolderOp(op)) throw new Error(`A folder can't ${String(op)}`);
      const grant = grantOf(context, id);
      switch (op) {
        case "list": {
          const opts = folderListOptions(b);
          const start = segs(a ?? "", true);
          const found = await handleAt(grant, start);
          if (!found) throw new Error(`Nothing is at "${folderPath(start)}" in the folder`);
          if (found.handle.kind !== "directory") throw new Error(`"${folderPath(start)}" is a file, not a folder`);
          const out: FolderEntry[] = [];
          const queue: Array<{ dir: Dir; rel: string; depth: number }> = [{ dir: found.handle as Dir, rel: folderPath(start), depth: 0 }];
          let visits = 0;
          while (queue.length && out.length < opts.max && visits < LIST_VISITS) {
            const { dir, rel, depth } = queue.shift()!;
            const rows: FolderEntry[] = [];
            const dirs = new Map<string, Dir>();
            for await (const [name, handle] of dir.entries()) {
              if (++visits > LIST_VISITS) break;
              if (!opts.hidden && name.startsWith(".")) continue;
              const path = rel ? `${rel}/${name}` : name;
              rows.push(await entryOf(handle, path));
              if (handle.kind === "directory") dirs.set(path, handle as Dir);
            }
            rows.sort((x, y) => (x.kind === y.kind ? x.name.localeCompare(y.name) : x.kind === "folder" ? -1 : 1));
            for (const row of rows) {
              if (out.length >= opts.max) break;
              out.push(row);
              if (opts.recursive && row.kind === "folder" && depth + 1 < FOLDER_LIMITS.depth) queue.push({ dir: dirs.get(row.path)!, rel: row.path, depth: depth + 1 });
            }
          }
          return out;
        }
        case "stat": {
          const s = segs(a ?? "", true);
          const found = await handleAt(grant, s);
          return found ? await entryOf(found.handle, folderPath(s)) : null;
        }
        case "readText":
        case "readBytes": {
          const s = segs(a);
          const file = await fileAt(grant, s);
          if (file.size > FOLDER_LIMITS.readBytes) throw new Error(`"${folderPath(s)}" is ${Math.round(file.size / 1024 / 1024)} MB; views read files up to ${FOLDER_LIMITS.readBytes / 1024 / 1024} MB`);
          return op === "readText" ? await file.text() : bytesToBase64(new Uint8Array(await file.arrayBuffer()));
        }
        case "file": {
          const file = await fileAt(grant, segs(a));
          return await store.describe(file, context.viewId, pickOptionsOf(b, false).imageSize);
        }
        case "writeText":
          return await writeFile(grant, segs(a), new Blob([typeof b === "string" ? b : String(b ?? "")]));
        case "writeBytes": {
          const s = segs(a);
          const content = fileContentOf(b, s[s.length - 1]!);
          if (content.kind === "held") return await writeFile(grant, s, store.held.get(context.viewId, content.id));
          if (content.kind === "bytes" && base64Size(content.base64) > VIEW_FILE_LIMITS.readBytes) throw new Error(`Bytes from a view can be up to ${VIEW_FILE_LIMITS.readBytes / 1024 / 1024} MB`);
          return await writeFile(grant, s, content.kind === "text" ? new Blob([content.text]) : new Blob([base64ToBytes(content.base64) as Uint8Array<ArrayBuffer>]));
        }
        case "mkdir": {
          const s = segs(a);
          const parent = await parentOf(grant, s, true);
          try {
            return await entryOf(await parent.getDirectoryHandle(s[s.length - 1]!, { create: true }), folderPath(s));
          } catch (error) {
            if (isMismatch(error)) throw new Error(`"${folderPath(s)}" is a file`);
            throw error;
          }
        }
        case "move":
        case "copy": {
          const from = segs(a);
          const to = segs(b);
          const overwrite = Boolean((c as { overwrite?: unknown } | null)?.overwrite);
          if (folderPath(from) === folderPath(to)) return await entryOf((await handleAt(grant, to))!.handle, folderPath(to));
          const source = await handleAt(grant, from);
          if (!source) throw new Error(`Nothing is at "${folderPath(from)}" in the folder`);
          const dest = await parentOf(grant, to, true);
          const name = to[to.length - 1]!;
          if (source.handle.kind === "directory" && (folderPath(to).startsWith(`${folderPath(from)}/`) || (await (source.handle as Dir).isSameEntry(dest)) || (await (source.handle as Dir).resolve(dest)) !== null)) {
            throw new Error(`"${folderPath(from)}" can't go inside itself`);
          }
          const movable = source.handle as Movable;
          const there = await handleAt(grant, to);
          // Another spelling of the same entry (letter case on some systems): a copy is already there; a move only renames.
          if (there && (await there.handle.isSameEntry(source.handle))) {
            if (op === "copy") return await entryOf(there.handle, folderPath(to));
            if (typeof movable.move !== "function") throw new Error(`This browser can't rename "${folderPath(from)}" to "${folderPath(to)}"`);
            await movable.move(dest, name);
            return await entryOf((await handleAt(grant, to))!.handle, folderPath(to));
          }
          if (there) {
            if (!overwrite) throw new Error(`"${folderPath(to)}" already exists (pass { overwrite: true } to replace it)`);
            if (there.handle.kind === "directory" || source.handle.kind === "directory") throw new Error(`"${folderPath(to)}" is there already; only a file replaces a file`);
          }
          if (op === "move" && typeof movable.move === "function" && !there) await movable.move(dest, name);
          else {
            // A folder moves only as itself: copying a tree and deleting the original could lose what changed meanwhile.
            if (op === "move" && source.handle.kind === "directory") throw new Error(`This browser can't move the folder "${folderPath(from)}"`);
            await copyInto(source.handle, dest, name, { entries: 0 });
            if (op === "move") await source.parent!.removeEntry(source.handle.name, { recursive: true });
          }
          return await entryOf((await handleAt(grant, to))!.handle, folderPath(to));
        }
        case "remove":
          // A browser deletes for good (it has no Trash), and `remove` promises the Trash: views move files instead here.
          throw new Error("Removing isn't available in a browser, where nothing can go to the Trash: open this in the Stella app, or move it to another folder");
      }
      return null;
    },
  };
}
