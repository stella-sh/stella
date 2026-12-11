/// <reference path="./natives.d.ts" />
// Files of a paired computer's own Drive, read on this phone. The computer's `drive.fileUrl` (and
// `drive.pagePreview`) name its own loopback, which the phone can't reach, so the device link hands
// the phone a `stella-link-drive:` URL of its own instead, as a computer's link hands it one on its
// own loopback (desktop-rune host/services/p2p/link-drive.ts). The app's fetch answers it, ranges
// included, with the computer's file read chunk by chunk over the link; a player, which opens a file
// rather than fetching one, gets a copy of it on disk (`copy`). Every chunk of a URL or a copy is
// read at the version `drive.fileUrl` (or `drive.pagePreview`) named and must come back naming it,
// so a file replaced mid-read fails instead of joining two versions. The URL is an opaque token only
// this run of the app knows, so nothing else can name a computer's file through it.

import type { DriveFileUrl, DrivePagePreview } from "@stella/contracts/backend/drive";
import { P2P_FILE_CHUNK, type P2pFileChunk } from "@stella/contracts/p2p";
import { PAGE_PREVIEW_CONTENT_TYPE, PAGE_PREVIEW_MAX_BYTES, type PagePreviewShape } from "@stella/contracts/page-preview";

export const LINK_DRIVE_SCHEME = "stella-link-drive:";

type ReadDrive = (
  computerId: string,
  path: string,
  offset: number,
  length: number,
  preview: PagePreviewShape | undefined,
  version: string,
) => Promise<P2pFileChunk>;

type Entry = {
  computerId: string;
  path: string;
  version: string;
  contentType: string;
  /** A file's size; a preview's is known only once it has come. */
  size: number;
  preview?: PagePreviewShape;
  expiresAt: number;
};

/** A preview can be a PNG where the computer couldn't make a JPEG: four times a JPEG's room. */
const PREVIEW_MAX_BYTES = PAGE_PREVIEW_MAX_BYTES * 4;
/** Chunks read ahead of the one being used (4 × 512 KiB in flight at most). */
const READ_AHEAD = 4;
/** Copies for players kept on disk at once (the newest is kept whatever its size). */
const COPIES_MAX_BYTES = 1024 * 1024 * 1024;

const fromBase64 = (data: string): Uint8Array => Uint8Array.from(atob(data), (c) => c.charCodeAt(0));

const hex = (bytes: Uint8Array, count: number) => {
  let out = "";
  for (let i = 0; i < count; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
};

const changed = () => new Error("That file changed on the computer while it was being read.");

export function createLinkDrive(readDrive: ReadDrive) {
  const entries = new Map<string, Entry>();
  /** One token per computer, file, version and shape, so a file's URL stays the same while it does. */
  const tokens = new Map<string, string>();

  const tokenFor = (entry: Entry): string => {
    const now = Date.now();
    for (const [token, known] of entries) {
      if (known.expiresAt > now) continue;
      entries.delete(token);
      tokens.delete(`${known.computerId}\0${known.path}\0${known.version}\0${known.preview ?? ""}`);
    }
    const key = `${entry.computerId}\0${entry.path}\0${entry.version}\0${entry.preview ?? ""}`;
    const known = tokens.get(key);
    const kept = known ? entries.get(known) : undefined;
    if (known && kept) {
      kept.expiresAt = Math.max(kept.expiresAt, entry.expiresAt);
      return known;
    }
    const token = hex(crypto.getRandomValues(new Uint8Array(24)), 24);
    entries.set(token, entry);
    tokens.set(key, token);
    return token;
  };

  const urlFor = (token: string, name: string) => `${LINK_DRIVE_SCHEME}//${token}/${encodeURIComponent(name || "file")}`;

  const url = (computerId: string, file: DriveFileUrl): string =>
    urlFor(
      tokenFor({ computerId, path: file.path, version: file.version ?? "", contentType: file.contentType, size: file.sizeBytes, expiresAt: file.expiresAt }),
      file.name,
    );

  const previewUrl = (computerId: string, preview: DrivePagePreview, shape: PagePreviewShape): string =>
    urlFor(
      tokenFor({ computerId, path: preview.path, version: preview.version ?? "", contentType: PAGE_PREVIEW_CONTENT_TYPE, size: -1, preview: shape, expiresAt: preview.expiresAt }),
      `${preview.path.split("/").pop() || "page"}.jpg`,
    );

  /** What a URL this made names, while it holds; null for any other. */
  const entryOf = (url: string): Entry | null => {
    if (!url.startsWith(LINK_DRIVE_SCHEME)) return null;
    const token = url.slice(LINK_DRIVE_SCHEME.length).replace(/^\/\//, "").split(/[/?#]/)[0] ?? "";
    const entry = entries.get(token);
    return entry && entry.version && entry.expiresAt > Date.now() ? entry : null;
  };

  /** One chunk of `entry`'s file at `offset`, checked against the size it was named with. */
  const chunkAt = async (entry: Entry, offset: number, length: number): Promise<Uint8Array> => {
    const chunk = await readDrive(entry.computerId, entry.path, offset, length, undefined, entry.version);
    if (chunk.size !== entry.size) throw changed();
    const bytes = fromBase64(chunk.data);
    if (bytes.length === 0) throw new Error("That file stopped coming before its end.");
    return bytes.subarray(0, length);
  };

  /**
   * Bytes `start` to `end` (inclusive) of `entry`'s file, in order, with a few chunks asked for
   * ahead. A chunk shorter than asked drops the ones ahead and goes on from where it ended.
   */
  const reader = (entry: Entry, start: number, end: number) => {
    let offset = start;
    let next = start;
    const ahead: { length: number; bytes: Promise<Uint8Array> }[] = [];
    const fill = () => {
      while (ahead.length < READ_AHEAD && next <= end) {
        const length = Math.min(P2P_FILE_CHUNK, end + 1 - next);
        const bytes = chunkAt(entry, next, length);
        bytes.catch(() => undefined);
        ahead.push({ length, bytes });
        next += length;
      }
    };
    return {
      /** The next bytes, or null once `end` has come. */
      async read(): Promise<Uint8Array | null> {
        if (offset > end) return null;
        fill();
        const head = ahead.shift()!;
        const bytes = await head.bytes;
        offset += bytes.length;
        if (bytes.length < head.length) {
          ahead.length = 0;
          next = offset;
        }
        return bytes;
      },
      stop() {
        offset = end + 1;
        ahead.length = 0;
      },
    };
  };

  /** A page's preview, read whole (its size is known only once the computer has drawn it). */
  const previewBytes = async (entry: Entry): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType?: string }> => {
    const parts: Uint8Array[] = [];
    let size = 0;
    let mimeType: string | undefined;
    for (;;) {
      const chunk = await readDrive(entry.computerId, entry.path, size, PREVIEW_MAX_BYTES - size, entry.preview, entry.version);
      const bytes = fromBase64(chunk.data);
      parts.push(bytes);
      size += bytes.length;
      mimeType ??= chunk.mimeType;
      if (chunk.done) break;
      if (bytes.length === 0 || size >= PREVIEW_MAX_BYTES) throw new Error("The page preview stopped coming.");
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      all.set(part, at);
      at += part.length;
    }
    return { bytes: all, ...(mimeType ? { mimeType } : {}) };
  };

  /** The app's fetch for a `stella-link-drive:` URL: the file (or the range asked for) from its computer. */
  const fetchUrl = async (request: Request): Promise<Response> => {
    const entry = entryOf(request.url);
    if (!entry) return new Response("Not found", { status: 404 });
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    if (entry.preview) {
      const { bytes, mimeType } = await previewBytes(entry);
      return new Response(request.method === "HEAD" ? null : bytes, {
        headers: { "content-type": mimeType || entry.contentType, "content-length": String(bytes.length) },
      });
    }
    const size = entry.size;
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
    let start = 0;
    let end = size - 1;
    let status = 200;
    // An empty file is all there is to it, whatever range was asked for.
    if (range && (range[1] || range[2]) && size > 0) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
      status = 206;
    }
    const headers: Record<string, string> = {
      "content-type": entry.contentType || "application/octet-stream",
      "content-length": String(Math.max(0, end - start + 1)),
      "accept-ranges": "bytes",
    };
    if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${size}`;
    if (request.method === "HEAD" || size === 0) return new Response(null, { status, headers });
    const bytes = reader(entry, start, end);
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (request.signal?.aborted) {
          bytes.stop();
          throw request.signal.reason ?? new Error("The read was stopped.");
        }
        const next = await bytes.read();
        if (next) controller.enqueue(next);
        else controller.close();
      },
      cancel() {
        bytes.stop();
      },
    });
    return new Response(body, { status, headers });
  };

  // Copies for players: in the app's caches, one per computer, file and version, newest last. A run
  // starts with none: what an earlier run left (named in the folder's index, as Android can't list
  // a folder) is cleared on the first copy.
  const folder = () => `${__native.env.caches}/link-drive`;
  const indexPath = () => `${folder()}/copies.json`;
  const copies = new Map<string, Promise<string>>();
  const sizes = new Map<string, { path: string; bytes: number }>();
  /** Every copy this run began (with its `.part`), by file name: what the next run clears. */
  const names = new Set<string>();
  let cleared = false;

  const clearLeftovers = () => {
    cleared = true;
    let left: string[] = [];
    try {
      const parsed = JSON.parse(__native.readText(indexPath()) ?? "[]") as unknown;
      if (Array.isArray(parsed)) left = parsed.filter((name): name is string => typeof name === "string" && /^[\w.]+$/.test(name));
    } catch {}
    for (const name of [...left, ...(__native.listFiles?.(folder()) ?? [])]) {
      __native.removeFile(`${folder()}/${name}`);
      __native.removeFile(`${folder()}/${name}.part`);
    }
    __native.removeFile(indexPath());
  };

  const note = (name: string) => {
    names.add(name);
    __native.writeFile(indexPath(), JSON.stringify([...names]));
  };

  const keepWithin = (newest: string) => {
    let total = 0;
    for (const kept of sizes.values()) total += kept.bytes;
    for (const [key, kept] of sizes) {
      if (total <= COPIES_MAX_BYTES) break;
      if (key === newest) continue;
      total -= kept.bytes;
      sizes.delete(key);
      copies.delete(key);
      __native.removeFile(kept.path);
    }
  };

  /**
   * A copy on this phone of the file a `stella-link-drive:` URL names (`file.url`, from this link's
   * `drive.fileUrl`), at exactly its version; the same path while that version is kept.
   */
  const copy = (file: DriveFileUrl): Promise<string> => {
    const entry = entryOf(file.url);
    if (!entry || entry.preview) return Promise.reject(new Error("That file can't be read from its computer here."));
    const key = `${entry.computerId}\0${entry.path}\0${entry.version}`;
    const known = copies.get(key);
    if (known) {
      const kept = sizes.get(key);
      if (kept) {
        // Newest last, so it is the last to go.
        sizes.delete(key);
        sizes.set(key, kept);
      }
      return known;
    }
    if (!cleared) clearLeftovers();
    const digest = hex(__native.digest("SHA-256", new TextEncoder().encode(key)), 16);
    const dot = entry.path.lastIndexOf(".");
    const extension = dot > entry.path.lastIndexOf("/") ? entry.path.slice(dot + 1).replace(/[^\w]/g, "").slice(0, 12) : "";
    const name = `${digest}${extension ? `.${extension}` : ""}`;
    const path = `${folder()}/${name}`;
    note(name);
    const work = (async () => {
      // Each chunk goes to disk as it arrives, into a file that takes the copy's name once all of it
      // is there: a large video is never whole in memory, and a cut-off copy is never used.
      const part = `${path}.part`;
      __native.removeFile(part);
      try {
        const bytes = reader(entry, 0, entry.size - 1);
        for (let next = await bytes.read(); next; next = await bytes.read()) {
          if (!__native.appendFile(part, next)) throw new Error("There isn't room on this phone for that file.");
        }
        if (entry.size === 0 ? !__native.writeFile(path, new Uint8Array()) : !__native.moveFile(part, path)) {
          throw new Error("There isn't room on this phone for that file.");
        }
      } catch (error) {
        __native.removeFile(part);
        throw error;
      }
      sizes.set(key, { path, bytes: entry.size });
      keepWithin(key);
      return path;
    })();
    copies.set(key, work);
    work.catch(() => {
      if (copies.get(key) === work) copies.delete(key);
    });
    return work;
  };

  return { url, previewUrl, fetch: fetchUrl, copy };
}

export type LinkDrive = ReturnType<typeof createLinkDrive>;