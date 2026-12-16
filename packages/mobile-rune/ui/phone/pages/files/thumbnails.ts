import { useEffect, useRef, useSyncExternalStore } from "react";
import { backendClient } from "@/platform/backend/backend-client";
import { setPhoneDrivePictures, setPhoneDriveThumbnails } from "../../../../../desktop-rune/ui/shell/phone";
import { fileExtension, type ThumbnailKind } from "./model";
import { phoneRequest } from "../../../native/app";
import { diagnosticsOwner } from "../../../../js/diagnostics";
import { remoteConversations } from "@stella/contracts/remote-conversations";
import { deviceFilesCurrent, deviceFilesGeneration, deviceFilesToken } from "@/features/workspace-display/device-files-generation";
import { oversizePicture, smallPictureCopy } from "../../../../js/oversize-picture";

// packages/mobile's file-thumbnails in Rune: a Drive file's picture, a video's poster frame, a
// recording's waveform, a document's first page (Quick Look's, as RN renders PDFs and Office
// files), a page preview or opening text, fetched once per version into the app's caches and kept
// across launches. Pictures are files on
// disk so the engine decodes them at the size they are drawn (`<image src={path} w>`), never at
// full size on a tile.

/** `page`: a document's first page (its width over height), drawn across its sheet from the top. */
export type Thumbnail = { kind: "image"; path: string; page?: number } | { kind: "text"; text: string } | { kind: "audio"; peaks: number[] };
export type ThumbnailState = { status: "pending" } | { status: "ready"; thumbnail: Thumbnail } | { status: "none" };

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 12 * 1024 * 1024;
const PEAKS = 52;
/** The largest tile a thumbnail is drawn in (points); the native side scales by the screen. */
const TILE = { width: 220, height: 220 } as const;
const TEXT_BYTES = 8 * 1024;
const TEXT_CHARS = 1_600;
const CONCURRENCY = 3;
const RETRY_AFTER_MS = 60_000;
const MAX_KEPT = 600;
const SAVE_AFTER_MS = 1_500;
/** 4: keys carry the server and account they were made under (thumbnailOwner). */
const INDEX_VERSION = 4;

const PENDING: ThumbnailState = { status: "pending" };
const NONE: ThumbnailState = { status: "none" };

const folder = () => `${__native.env.caches}/file-thumbnails`;
const indexPath = () => `${folder()}/index.json`;

type Stored = { kind: "image"; file: string; page?: number } | { kind: "text"; text: string } | { kind: "audio"; peaks: number[] };
type Kept = { version: number; thumbnail: Stored };

let kept: Map<string, Kept> | null = null;
const states = new Map<string, ThumbnailState>();
const failed = new Map<string, number>();
/** Files that have no picture (an Office document Android can't draw), by the version found so: not downloaded again for it. */
const pictureless = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
/**
 * One thumbnail being made: the account generation it started under (device-files-generation),
 * the stop for its downloads, and every file it writes or has the phone write. Work that outlives
 * its account (a sign-out, another account signing in) keeps none of it: its files are removed,
 * and it neither keeps an index entry nor publishes a picture.
 */
type Work = { started: number; controller: AbortController; wrote: Set<string> };
type Job = { id: string; version: number; run: (work: Work) => Promise<Thumbnail | null> };
const queue: Job[] = [];
const running = new Map<string, Work>();
/** Every piece of work under way, the file viewer's strip's included: stopped when the account's files go. */
const working = new Set<Work>();

class StaleWork extends Error {}

const startWork = (): Work => {
  const work: Work = { started: deviceFilesGeneration(), controller: new AbortController(), wrote: new Set() };
  working.add(work);
  return work;
};

/** Throws once the account the work started for is gone, before it writes anything more. */
const stillCurrent = (work: Work) => {
  if (!deviceFilesCurrent(work.started)) throw new StaleWork();
};

/** A file this work writes (or has the phone write): removed if the work turns out to be stale. */
const writing = (work: Work, path: string): string => {
  work.wrote.add(path);
  return path;
};

/** The work is over. True when it is still the signed-in account's; else everything it wrote is removed. */
const finishWork = (work: Work): boolean => {
  working.delete(work);
  if (deviceFilesCurrent(work.started)) return true;
  for (const path of work.wrote) __native.removeFile(path);
  return false;
};
let saveTimer: ReturnType<typeof setTimeout> | null = null;

const keptEntries = (): Map<string, Kept> => {
  if (kept) return kept;
  kept = new Map();
  try {
    const parsed = JSON.parse(__native.readText(indexPath()) ?? "{}") as { version?: number; entries?: [string, Kept][] };
    if (parsed.version === INDEX_VERSION && Array.isArray(parsed.entries)) for (const [id, entry] of parsed.entries) kept.set(id, entry);
    else if (parsed.version !== undefined) dropUnownedPictures();
  } catch {}
  return kept;
};

/** An older index's pictures were kept by Drive path alone, whoever's they were: gone, never shown to whoever signs in next. */
const dropUnownedPictures = () => {
  for (const name of __native.listFiles?.(folder()) ?? []) if (name !== "index.json") __native.removeFile(`${folder()}/${name}`);
};

/**
 * Whose Drive a thumbnail is of: this server and its signed-in account (diagnostics' owner tag).
 * Two accounts on one phone can have files at the same path; a picture is only ever found again
 * under the account it was made for. Null while the session is unknown or signed out: no Drive.
 */
const thumbnailOwner = (): string | null => diagnosticsOwner() ?? null;
const thumbnailId = (owner: string, kind: ThumbnailKind, drivePath: string) => `${owner}|${kind}|${drivePath}`;
/** A paired computer's file (`peer`: that computer's chat), kept apart from the account Drive's file at the same path. */
const peerThumbnailId = (owner: string, peer: string, kind: ThumbnailKind, drivePath: string) => `${owner}|computer:${peer}|${kind}|${drivePath}`;

const save = () => {
  saveTimer = null;
  const payload = JSON.stringify({ version: INDEX_VERSION, entries: [...keptEntries()] });
  if (__native.writeFileLater) __native.writeFileLater(indexPath(), payload);
  else __native.writeFile(indexPath(), payload);
};

const stored = (thumbnail: Thumbnail): Stored =>
  thumbnail.kind === "image" ? { kind: "image", file: thumbnail.path.slice(thumbnail.path.lastIndexOf("/") + 1), ...(thumbnail.page ? { page: thumbnail.page } : {}) } : thumbnail;

const restored = (thumbnail: Stored): Thumbnail => (thumbnail.kind === "image" ? { kind: "image", path: `${folder()}/${thumbnail.file}`, ...(thumbnail.page ? { page: thumbnail.page } : {}) } : thumbnail);

/** The picture this cache keeps for a Drive image, if any (the file viewer's strip shows it). */
export const keptDrivePicture = (drivePath: string): string | null => {
  const owner = thumbnailOwner();
  if (!owner) return null;
  const known = keptEntry(thumbnailId(owner, "image", drivePath))?.thumbnail;
  return known?.kind === "image" ? `${folder()}/${known.file}` : null;
};

/** A kept thumbnail, but not a picture too long for the engine to draw (kept before tiles drew small copies): that one is made again. */
const keptEntry = (id: string): Kept | undefined => {
  const known = keptEntries().get(id);
  if (known?.thumbnail.kind !== "image") return known;
  const path = `${folder()}/${known.thumbnail.file}`;
  return __native.fileSize(path) > 0 && !oversizePicture(path) ? known : undefined;
};

const keep = (id: string, version: number, thumbnail: Thumbnail) => {
  const entries = keptEntries();
  entries.delete(id);
  entries.set(id, { version, thumbnail: stored(thumbnail) });
  while (entries.size > MAX_KEPT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
  saveTimer ??= setTimeout(save, SAVE_AFTER_MS);
};

const hashOf = (value: string): string => {
  let hash = 5381;
  let mix = 52711;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    hash = (hash * 33) ^ code;
    mix = (mix * 31) ^ (code + index);
  }
  return `${(hash >>> 0).toString(16)}${(mix >>> 0).toString(16)}`;
};

const publish = (id: string, state: ThumbnailState) => {
  states.set(id, state);
  for (const listener of listeners.get(id) ?? []) listener();
};

/** A file this work makes. Named by the account generation too: a stale job's clean-up never removes what newer work wrote for the same file. */
const pathFor = (work: Work, id: string, version: number, extension: string) => `${folder()}/${hashOf(`${id}|${version}|${work.started}`)}.${extension}`;

/** A file's bytes into the cache folder, or null when it is empty or larger than `max`. */
const fetchTo = async (work: Work, url: string, path: string, max: number): Promise<string | null> => {
  const response = await fetch(url, { signal: work.controller.signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > max) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > max) return null;
  stillCurrent(work);
  return __native.writeFile(writing(work, path), bytes) ? path : null;
};

const download = async (work: Work, url: string, id: string, version: number, extension: string): Promise<Thumbnail | null> => {
  const path = await fetchTo(work, url, pathFor(work, id, version, extension), MAX_IMAGE_BYTES);
  if (!path) return null;
  // Too long for the engine to draw (a full-page screenshot): a copy small enough, made by the phone.
  const over = oversizePicture(path);
  if (!over) return { kind: "image", path };
  try {
    const small = await smallPictureCopy(path, over, writing(work, pathFor(work, id, version, "small.jpg")), TILE.width, deviceFilesToken(work.started));
    return small ? { kind: "image", path: small } : null;
  } finally {
    __native.removeFile(path);
  }
};

/** Pictures the engine can't decode itself (HEIC, AVIF), drawn by Quick Look as for documents. */
const QUICK_LOOK_IMAGES = new Set(["heic", "heif", "avif", "tif", "tiff"]);

/** Quick Look's picture of a downloaded file, written beside it as a JPEG; the download is dropped. */
const quickLook = async (work: Work, source: string, id: string, version: number): Promise<{ path: string; aspect: number } | null> => {
  const out = writing(work, pathFor(work, id, version, "jpg"));
  try {
    const result = await phoneRequest<{ path: string; width: number; height: number }>("media.thumbnail", { path: source, out, token: deviceFilesToken(work.started), ...TILE });
    return { path: result.path, aspect: result.height > 0 ? result.width / result.height : 1 };
  } catch {
    return null;
  } finally {
    __native.removeFile(source);
  }
};

/** A Drive file's signed link, asked for this work: none once its account has gone. */
const fileUrl = async (work: Work, drivePath: string): Promise<string> => {
  const { url } = await backendClient.call("drive.fileUrl", { path: drivePath });
  stillCurrent(work);
  return url;
};

const load = async (work: Work, kind: ThumbnailKind, drivePath: string, id: string, version: number, extension: string): Promise<Thumbnail | null> => {
  if (kind === "image") {
    const url = await fileUrl(work, drivePath);
    if (QUICK_LOOK_IMAGES.has(extension)) {
      const source = await fetchTo(work, url, pathFor(work, id, version, `src.${extension}`), MAX_IMAGE_BYTES);
      const picture = source ? await quickLook(work, source, id, version) : null;
      return picture ? { kind: "image", path: picture.path } : null;
    }
    return await download(work, url, id, version, extension || "img");
  }
  if (kind === "video") {
    // Streamed: AVFoundation reads only what the frame needs from the signed link.
    const url = await fileUrl(work, drivePath);
    const poster = await phoneRequest<{ path: string }>("media.videoPoster", { url, out: writing(work, pathFor(work, id, version, "jpg")), token: deviceFilesToken(work.started), ...TILE });
    return { kind: "image", path: poster.path };
  }
  if (kind === "audio") {
    const url = await fileUrl(work, drivePath);
    const source = await fetchTo(work, url, pathFor(work, id, version, `src.${extension || "audio"}`), MAX_AUDIO_BYTES);
    if (!source) return null;
    try {
      const { peaks } = await phoneRequest<{ peaks: number[] }>("media.audioPeaks", { path: source, count: PEAKS });
      return peaks.length > 0 ? { kind: "audio", peaks } : null;
    } finally {
      __native.removeFile(source);
    }
  }
  if (kind === "document") {
    const url = await fileUrl(work, drivePath);
    const source = await fetchTo(work, url, pathFor(work, id, version, `src.${extension}`), MAX_DOCUMENT_BYTES);
    const picture = source ? await quickLook(work, source, id, version) : null;
    return picture ? { kind: "image", path: picture.path, page: picture.aspect } : null;
  }
  if (kind === "html") {
    const preview = await backendClient.call("drive.pagePreview", { path: drivePath, shape: "page" }).catch(() => backendClient.call("drive.pagePreview", { path: drivePath }));
    stillCurrent(work);
    return await download(work, preview.url, id, version, "jpg");
  }
  if (kind === "text") {
    const url = await fileUrl(work, drivePath);
    const response = await fetch(url, { headers: { Range: `bytes=0-${TEXT_BYTES - 1}` }, signal: work.controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    return { kind: "text", text: text.slice(0, TEXT_CHARS) };
  }
  return null;
};

const pump = () => {
  while (running.size < CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    const work = startWork();
    running.set(job.id, work);
    void job
      .run(work)
      .then((thumbnail) => {
        if (!finishWork(work)) return;
        if (!thumbnail) {
          pictureless.set(job.id, job.version);
          return publish(job.id, NONE);
        }
        keep(job.id, job.version, thumbnail);
        publish(job.id, { status: "ready", thumbnail });
      })
      .catch(() => {
        if (!finishWork(work)) return;
        failed.set(job.id, Date.now());
        publish(job.id, NONE);
      })
      .finally(() => {
        if (running.get(job.id) === work) running.delete(job.id);
        pump();
      });
  }
};

const request = (id: string, kind: ThumbnailKind, drivePath: string, version: number, extension: string) => {
  if (running.has(id) || queue.some((job) => job.id === id)) return;
  const known = keptEntry(id);
  if (known && known.version === version) {
    if (states.get(id)?.status !== "ready") publish(id, { status: "ready", thumbnail: restored(known.thumbnail) });
    return;
  }
  const state = states.get(id);
  if (state?.status === "ready" && known?.version === version) return;
  if (pictureless.get(id) === version) return;
  const failedAt = failed.get(id);
  if (failedAt && Date.now() - failedAt < RETRY_AFTER_MS) return;
  failed.delete(id);
  queue.push({ id, version, run: (work) => load(work, kind, drivePath, id, version, extension) });
  pump();
};

const subscribe = (id: string) => (listener: () => void) => {
  let set = listeners.get(id);
  if (!set) listeners.set(id, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(id);
  };
};

const subscribers = new Map<string, (listener: () => void) => () => void>();
const subscriberFor = (id: string) => {
  let fn = subscribers.get(id);
  if (!fn) subscribers.set(id, (fn = subscribe(id)));
  return fn;
};

const stateOf = (id: string, version: number): ThumbnailState => {
  const state = states.get(id);
  if (state) return state;
  const known = keptEntry(id);
  if (known && known.version === version) {
    const ready: ThumbnailState = { status: "ready", thumbnail: restored(known.thumbnail) };
    states.set(id, ready);
    return ready;
  }
  return PENDING;
};

/**
 * A Drive file's thumbnail. It loads once `wanted` (the file's row is near the screen), and what
 * loaded before shows at once, so a tile scrolled back to never flashes empty.
 */
const FADE_IN = { opacity: 0, dur: 0.14 } as const;

/** The fade for a thumbnail's picture: only when it arrives while its row is on screen. A row the
 * list mounts again as it scrolls (its overscan) shows its picture at once, without a flash. */
export function useThumbnailFade(ready: boolean): typeof FADE_IN | undefined {
  return useRef(!ready).current ? FADE_IN : undefined;
}

export function useFileThumbnail(kind: ThumbnailKind, drivePath: string, version: number, extension: string, wanted: boolean): ThumbnailState {
  const owner = thumbnailOwner();
  const id = owner ? thumbnailId(owner, kind, drivePath) : "";
  const loadable = kind !== "none" && !!owner;
  const state = useSyncExternalStore(subscriberFor(id), () => (loadable && drivePath ? stateOf(id, version) : NONE));
  useEffect(() => {
    if (!loadable || !drivePath || !wanted) return;
    request(id, kind, drivePath, version, extension);
  }, [drivePath, extension, id, kind, loadable, version, wanted]);
  return state;
}

/** Version of a thumbnail made for the file viewer's strip, which doesn't know the file's: the Files tab makes its own over it. */
const STRIP_VERSION = -1;

/** A paired computer's file in the strip: that computer's chat, and the version of the file it names. */
export type PeerDriveFile = { owner: string; version: string };

/**
 * A paired computer's file, read only from that computer over the device link at exactly
 * `version` into `out`: never from the account's Drive, which may hold another file at that path.
 */
const readFromComputer = async (work: Work, peer: PeerDriveFile, drivePath: string, out: string, max: number): Promise<string | null> => {
  const read = remoteConversations()?.readDrive;
  if (!read) return null;
  const parts: Uint8Array[] = [];
  let size = 0;
  await read(peer.owner, drivePath, (bytes) => {
    stillCurrent(work);
    size += bytes.length;
    if (size > max) throw new Error("That file is too large for a thumbnail.");
    parts.push(bytes);
  }, { version: peer.version });
  stillCurrent(work);
  if (size === 0) return null;
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return __native.writeFile(writing(work, out), all) ? out : null;
};

/** The strip's picture of a paired computer's picture or PDF. A video's poster would need the whole file first: none. */
const loadFromComputer = async (work: Work, peer: PeerDriveFile, kind: ThumbnailKind, drivePath: string, id: string, extension: string): Promise<Thumbnail | null> => {
  if (kind === "image" && !QUICK_LOOK_IMAGES.has(extension)) {
    const path = await readFromComputer(work, peer, drivePath, pathFor(work, id, STRIP_VERSION, extension || "img"), MAX_IMAGE_BYTES);
    return path ? { kind: "image", path } : null;
  }
  if (kind !== "image" && kind !== "document") return null;
  const max = kind === "image" ? MAX_IMAGE_BYTES : MAX_DOCUMENT_BYTES;
  const source = await readFromComputer(work, peer, drivePath, pathFor(work, id, STRIP_VERSION, `src.${extension}`), max);
  const picture = source ? await quickLook(work, source, id, STRIP_VERSION) : null;
  if (!picture) return null;
  return kind === "image" ? { kind: "image", path: picture.path } : { kind: "image", path: picture.path, page: picture.aspect };
};

/**
 * The file viewer's strip's picture of a Drive file: what the Files tab keeps for it, else made
 * now the same way (a video's poster, a PDF's first page) and kept. `peer`: the file is in a paired
 * computer's own Drive, kept apart from the account's file at the same path and read only from it.
 */
const stripThumbnail = async (stripKind: "image" | "video" | "pdf", drivePath: string, peer?: PeerDriveFile | null): Promise<string | null> => {
  const kind: ThumbnailKind = stripKind === "pdf" ? "document" : stripKind;
  const owner = thumbnailOwner();
  if (!owner) return null;
  if (peer && !peer.version) return null;
  const id = peer ? peerThumbnailId(owner, peer.owner, kind, `${drivePath}|${peer.version}`) : thumbnailId(owner, kind, drivePath);
  const known = keptEntry(id)?.thumbnail;
  if (known?.kind === "image") return `${folder()}/${known.file}`;
  const work = startWork();
  let thumbnail: Thumbnail | null;
  try {
    thumbnail = peer
      ? await loadFromComputer(work, peer, kind, drivePath, id, fileExtension(drivePath))
      : await load(work, kind, drivePath, id, STRIP_VERSION, fileExtension(drivePath));
  } catch (error) {
    if (finishWork(work)) throw error;
    return null;
  }
  if (!finishWork(work)) return null;
  if (thumbnail?.kind !== "image") return null;
  if (!keptEntry(id)) keep(id, STRIP_VERSION, thumbnail);
  return thumbnail.path;
};

/**
 * Leaving an account or server: its pictures go from the phone, not only out of reach. Called
 * after `retireDeviceFiles` (account-files.ts): work under way is stopped, and whatever it still
 * makes is removed rather than kept or shown.
 */
export const forgetFileThumbnails = (): void => {
  for (const work of working) work.controller.abort();
  working.clear();
  running.clear();
  queue.length = 0;
  keptEntries().clear();
  states.clear();
  failed.clear();
  pictureless.clear();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  dropUnownedPictures();
  save();
};

/**
 * Once the phone's native writers have retired the old account's token (account-files.ts): any
 * picture one of them committed for it before then, which no index entry or work of today names, goes.
 */
export const sweepFileThumbnails = (): void => {
  const keep = new Set<string>(["index.json"]);
  for (const entry of keptEntries().values()) if (entry.thumbnail.kind === "image") keep.add(entry.thumbnail.file);
  for (const work of working) for (const path of work.wrote) keep.add(path.slice(path.lastIndexOf("/") + 1));
  // A dot file is a native write under way (Android's `.<name>.tmp`): its own writer renames or removes it.
  for (const name of __native.listFiles?.(folder()) ?? []) if (!keep.has(name) && !name.startsWith(".")) __native.removeFile(`${folder()}/${name}`);
};

setPhoneDrivePictures(keptDrivePicture);
setPhoneDriveThumbnails(stripThumbnail);