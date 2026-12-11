import { open } from "node:fs/promises";
import type { Dispatch, SetStateAction } from "react";
import type { ChatContext } from "@/shared/types/desktop";
import { applyProcessedAttachments, attachFilesToContext } from "@/features/chat/lib/file-attach";
import { platformCapabilities } from "@/platform/capabilities";
import { attachmentContentType } from "@stella/contracts/attachment-content-type";
import { bytesToBase64 } from "../host/base64";

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", heic: "image/heic", avif: "image/avif", bmp: "image/bmp",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json", html: "text/html",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", zip: "application/zip",
};

/** A dropped path as the `File` Electron hands the renderer: the bytes, plus `path` for `getPathForFile`. */
export const fileFromPath = (filePath: string): File => {
  const name = filePath.split(/[\\/]/).pop() ?? filePath;
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const source = Bun.file(filePath);
  const file = new File([source], name, { type: MIME_BY_EXT[ext] ?? source.type ?? "", lastModified: source.lastModified });
  Object.defineProperty(file, "path", { value: filePath, enumerable: false });
  return file;
};

type SetChatContext = Dispatch<SetStateAction<ChatContext | null>>;

const PREVIEW_MAX_EDGE_PX = 1024;
const PREVIEW_CONCURRENCY = 3;
const MAX_PREVIEW_CACHE_ENTRIES = 64;

type FileIdentity = {
  dev: bigint;
  ino: bigint;
  size: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
};

type CachedPreview = FileIdentity & {
  preview: { dataUrl: string; width: number; height: number };
};

const previewCache = new Map<string, CachedPreview>();
const previewInFlight = new Map<string, Promise<{ dataUrl: string; width: number; height: number } | null>>();

const sameFileIdentity = (a: FileIdentity, b: FileIdentity): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.ctimeNs === b.ctimeNs &&
  a.mtimeNs === b.mtimeNs;

const rememberPreview = (filePath: string, entry: CachedPreview) => {
  previewCache.delete(filePath);
  previewCache.set(filePath, entry);
  while (previewCache.size > MAX_PREVIEW_CACHE_ENTRIES) {
    const oldest = previewCache.keys().next().value;
    if (oldest === undefined) break;
    previewCache.delete(oldest);
  }
};

/**
 * Verifies read access by opening `filePath` and inspecting the opened fd's identity (`dev`, `ino`, `size`, `ctimeNs`, `mtimeNs`).
 * Revoked permissions or same-size replacements never hit a stale cached preview.
 */
const probeReadableFileIdentity = async (filePath: string): Promise<FileIdentity | null> => {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) return null;
    return {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      ctimeNs: st.ctimeNs,
      mtimeNs: st.mtimeNs,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

const loadCachedPreview = async (
  filePath: string,
  previewFn: (file: string, maxEdge: number) => Promise<{ dataUrl: string; width: number; height: number } | null>,
): Promise<{ dataUrl: string; width: number; height: number } | null> => {
  const identity = await probeReadableFileIdentity(filePath);
  if (!identity) {
    previewCache.delete(filePath);
    return null;
  }

  const cached = previewCache.get(filePath);
  if (cached && sameFileIdentity(cached, identity)) {
    rememberPreview(filePath, cached);
    return cached.preview;
  }

  const inflightKey = `${filePath}\0${identity.dev}\0${identity.ino}\0${identity.size}\0${identity.ctimeNs}\0${identity.mtimeNs}`;
  const existing = previewInFlight.get(inflightKey);
  if (existing) return await existing;

  const work = previewFn(filePath, PREVIEW_MAX_EDGE_PX)
    .then(async (result) => {
      if (!result) return null;
      // Re-verify the file did not change while decoding before caching under this identity.
      const after = await probeReadableFileIdentity(filePath);
      if (after && sameFileIdentity(after, identity)) {
        rememberPreview(filePath, { ...identity, preview: result });
      } else {
        previewCache.delete(filePath);
      }
      return result;
    })
    .finally(() => {
      previewInFlight.delete(inflightKey);
    });
  previewInFlight.set(inflightKey, work);
  return await work;
};

/** `items.map(run)` with at most `limit` running at once, results in order. */
const mapLimit = async <T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};
const PREVIEW_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp"]);

const nameOf = (filePath: string) => filePath.split(/[\\/]/).pop() ?? filePath;
const isPreviewImage = (filePath: string) => PREVIEW_IMAGE_TYPES.has(attachmentContentType({ declared: "", name: nameOf(filePath) }));

type Screenshot = { dataUrl: string; width: number; height: number; previewUrl?: string; filePath?: string };

/**
 * desktop-ui's `attachFilesToContext` for files the engine hands over by path. Images become
 * screenshot tiles with a preview decoded off the UI thread (desktop-ui decodes them with
 * `createImageBitmap` and a canvas, which Rune's UI doesn't have); `inline` images (a pasted
 * bitmap the engine saved to a temporary file) carry their bytes instead of the path.
 */
export async function attachPathsToContext(paths: readonly string[], setChatContext: SetChatContext, options?: { inline?: readonly string[] }): Promise<void> {
  const preview = globalThis.stella.host?.imagePreview;
  if (platformCapabilities.browserUploads || !preview) {
    await attachFilesToContext(paths.map(fileFromPath), setChatContext);
    return;
  }
  const inline = new Set(options?.inline ?? []);
  const images = paths.filter(isPreviewImage);
  const others = paths.filter((filePath) => !isPreviewImage(filePath));
  // A few at a time: each image's bytes (and an inline one's base64) are held while it is read, so a drop of many
  // large photos never reads them all at once. The host queues its decodes the same way.
  const decoded = await mapLimit(images, PREVIEW_CONCURRENCY, async (filePath): Promise<Screenshot | string> => {
    const shown = await loadCachedPreview(filePath, preview);
    if (!shown) return filePath;
    if (!inline.has(filePath)) return { dataUrl: shown.dataUrl, filePath, width: shown.width, height: shown.height };
    const type = attachmentContentType({ declared: "", name: nameOf(filePath) });
    const bytes = bytesToBase64(new Uint8Array(await Bun.file(filePath).arrayBuffer()));
    return { dataUrl: `data:${type};base64,${bytes}`, previewUrl: shown.dataUrl, width: shown.width, height: shown.height };
  });
  const screenshots = decoded.filter((entry): entry is Screenshot => typeof entry !== "string");
  const undecoded = decoded.filter((entry): entry is string => typeof entry === "string");
  applyProcessedAttachments({ screenshots, files: [] }, setChatContext);
  const files = [...undecoded, ...others];
  if (files.length > 0) await attachFilesToContext(files.map(fileFromPath), setChatContext);
}
