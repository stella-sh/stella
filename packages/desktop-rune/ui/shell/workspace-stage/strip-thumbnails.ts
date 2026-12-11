import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { useEffect, useRef, useState } from "react";
import { useDriveFileVersion } from "@/features/cloud/drive-file-versions";
import { driveFileLink, peekDriveFileLink } from "@/features/cloud/CloudFileSource";
import { subscribeBackendAccount } from "@/platform/backend/backend-client";
import { onPhone, phoneDrivePicture, phoneDriveThumbnail } from "../phone";
import { base64ToBytes } from "../../host/base64";

const MAX_KEPT = 160;
const MAX_KEPT_BYTES = 8 * 1024 * 1024;
const PAGE_RASTER_TIMEOUT_MS = 10_000;
const RUNNING_AT_ONCE = 2;
/** A page's longest side: sharp on a folder grid tile at 2× (the strip's 120 px tile only needs half). */
const PAGE_RASTER_PX = 480;
const START_DELAY_MS = 260;

export type StripThumbKind = "image" | "video" | "pdf";

type Thumb = { url: string | null; bytes: number; done: boolean; listeners: Set<() => void> };

const thumbs = new Map<string, Thumb>();
let keptBytes = 0;
const queue: Array<{ key: string; run: () => Promise<string | null> }> = [];
let running = 0;
let delayUntil = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

const keyOf = (kind: StripThumbKind, filePath: string) => `${kind}\0${filePath}`;
const driveKeyOf = (kind: StripThumbKind, drivePath: string, version: string) => `drive\0${kind}\0${drivePath}\0${version}`;
/** A paired computer's file: kept apart from the account Drive's file at the same path. */
const peerDriveKeyOf = (kind: StripThumbKind, owner: string, drivePath: string, version: string) => `peer\0${owner}\0${kind}\0${drivePath}\0${version}`;

/** A video's poster frame, rasterized by main's evidence cards (ffmpeg / Quick Look) off the UI thread. */
const videoThumb = async (filePath: string): Promise<string | null> => {
  const set = await window.desktop?.chatEvidence?.cards([filePath]);
  return set?.cards[0]?.thumbnail ?? null;
};

const pageRasterCommand = (filePath: string, dir: string): string[] | null => {
  if (process.platform === "darwin") return ["/usr/bin/qlmanage", "-t", "-s", String(PAGE_RASTER_PX), "-o", dir, filePath];
  if (process.platform === "linux") return ["pdftoppm", "-png", "-f", "1", "-l", "1", "-scale-to", String(PAGE_RASTER_PX), filePath, join(dir, "page")];
  return null;
};

/** A PDF's first page, rasterized by the system's own renderer in its own process. */
const pdfThumb = async (filePath: string): Promise<string | null> => {
  const dir = await mkdtemp(join(tmpdir(), "stella-strip-"));
  try {
    const command = pageRasterCommand(filePath, dir);
    if (!command) return null;
    const child = Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
    const timeout = setTimeout(() => child.kill(), PAGE_RASTER_TIMEOUT_MS);
    await child.exited.finally(() => clearTimeout(timeout));
    const produced = (await readdir(dir)).find((name) => name.toLowerCase().endsWith(".png"));
    if (!produced) return null;
    return `data:image/png;base64,${(await readFile(join(dir, produced))).toString("base64")}`;
  } catch {
    return null;
  } finally {
    void rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

const DRIVE_PDF_MAX_BYTES = 40 * 1024 * 1024;

const drivePdfThumb = async (url: string): Promise<string | null> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`PDF download failed: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > DRIVE_PDF_MAX_BYTES) return null;
  const dir = await mkdtemp(join(tmpdir(), "stella-strip-pdf-"));
  try {
    const file = join(dir, "page.pdf");
    await writeFile(file, bytes);
    return await pdfThumb(file);
  } finally {
    void rm(dir, { recursive: true, force: true }).catch(() => {});
  }
};

/**
 * A Drive file's strip picture. `owner`: the file is in a paired computer's own Drive (that
 * computer's chat), at `version` as it named it; its picture comes only from that computer, never
 * from the account's Drive, which may hold an unrelated file at the same path.
 */
const driveThumb = async (kind: StripThumbKind, drivePath: string, owner: string | null, version: string): Promise<string | null> => {
  const host = window.desktop?.chatEvidence;
  if (!host?.driveCards) {
    // The phone has no evidence host: its Files tab's thumbnails stand in (a picture, a video's
    // poster, a PDF's first page), else a picture shows as the file itself.
    // The web build: a picture of the account's Drive draws from its own link; videos and PDFs keep their icon.
    if (!onPhone()) return kind === "image" && !owner ? (await driveFileLink(drivePath)).url : null;
    const made = phoneDriveThumbnail(kind, drivePath, owner ? { owner, version } : null);
    if (made) {
      const path = await made.catch(() => null);
      if (path || kind !== "image") return path;
    }
    // A paired computer's picture has no link this phone can draw from: none rather than the account's.
    if (kind !== "image" || owner) return null;
    return phoneDrivePicture(drivePath) ?? (await driveFileLink(drivePath)).url;
  }
  const link = await driveFileLink(drivePath, owner);
  // Drive's evidence cards make no still for a PDF: its first page is drawn here from a downloaded copy, as a local one is.
  if (kind === "pdf") return link.sizeBytes > 0 && link.sizeBytes <= DRIVE_PDF_MAX_BYTES ? await drivePdfThumb(link.url) : null;
  const [card] = await host.driveCards([
    {
      drivePath: link.path,
      url: link.url,
      sizeBytes: link.sizeBytes,
      contentType: link.contentType,
      version: link.version,
      ...(owner ? { scope: `computer:${owner}`, owner } : {}),
    },
  ]);
  return card?.thumbnail ?? null;
};

const notify = (thumb: Thumb) => {
  for (const listener of [...thumb.listeners]) listener();
};

const forgetOldest = () => {
  if (thumbs.size <= MAX_KEPT && keptBytes <= MAX_KEPT_BYTES) return;
  for (const [key, thumb] of thumbs) {
    if (thumbs.size <= MAX_KEPT && keptBytes <= MAX_KEPT_BYTES) return;
    if (!thumb.done || thumb.listeners.size > 0) continue;
    keptBytes = Math.max(0, keptBytes - thumb.bytes);
    thumbs.delete(key);
  }
};

const pump = () => {
  if (timer) return;
  const wait = delayUntil - performance.now();
  if (wait > 0) {
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, wait);
    return;
  }
  while (running < RUNNING_AT_ONCE) {
    const job = queue.pop();
    if (!job) return;
    const thumb = thumbs.get(job.key);
    if (!thumb || thumb.done || thumb.listeners.size === 0) {
      if (thumb && !thumb.done) thumbs.delete(job.key);
      continue;
    }
    running += 1;
    void job
      .run()
      .then(
        (url) => ({ url, failed: false }),
        () => ({ url: null, failed: true }),
      )
      .then(({ url, failed }) => {
        running -= 1;
        thumb.url = url;
        thumb.bytes = url ? url.length : 0;
        thumb.done = true;
        if (failed && thumbs.get(job.key) === thumb) {
          thumbs.delete(job.key);
        } else {
          keptBytes += thumb.bytes;
        }
        notify(thumb);
        forgetOldest();
        pump();
      });
  }
};

// Another account's Drive pictures are never shown for this one's (a phone's account switch removes their files too).
subscribeBackendAccount(() => {
  for (const [key, thumb] of thumbs) {
    if (!key.startsWith("drive\0") && !key.startsWith("peer\0")) continue;
    keptBytes = Math.max(0, keptBytes - thumb.bytes);
    thumbs.delete(key);
  }
});

export const deferStripThumbnails = () => {
  delayUntil = performance.now() + START_DELAY_MS;
};

const request = (key: string, run: () => Promise<string | null>): Thumb => {
  const existing = thumbs.get(key);
  if (existing) {
    thumbs.delete(key);
    thumbs.set(key, existing);
    return existing;
  }
  const thumb: Thumb = { url: null, bytes: 0, done: false, listeners: new Set() };
  thumbs.set(key, thumb);
  queue.push({ key, run });
  queueMicrotask(pump);
  return thumb;
};

// The desktop keeps the signed-in account's Drive synced into <data dir>/drive (runtime drive-sync). A file
// there with the size the Drive lists is that file, so its still is drawn from disk: no download, full detail.
const DRIVE_MIRROR_KEPT = 2_000;
const mirrorChecks = new Map<string, string | null>();
const driveMirrorRoot = () => join(process.env.STELLA_DATA_DIR?.trim() || join(homedir(), ".stella"), "drive");

/**
 * This computer's synced copy of an account Drive file of `sizeBytes`: its path, null when there is none
 * (or it differs, or this isn't the desktop), undefined while looking.
 */
export const useDriveMirrorPath = (drivePath: string | null, sizeBytes: number): string | null | undefined => {
  const key = drivePath ? `${drivePath}\0${sizeBytes}` : null;
  const [found, setFound] = useState<{ key: string; path: string | null } | null>(null);
  const known = key !== null ? mirrorChecks.get(key) : undefined;
  useEffect(() => {
    if (!key || !drivePath || known !== undefined) return;
    if (onPhone() || !window.desktop?.chatEvidence || drivePath.split("/").some((part) => part === ".." || part === "")) {
      mirrorChecks.set(key, null);
      setFound({ key, path: null });
      return;
    }
    let live = true;
    const local = join(driveMirrorRoot(), ...drivePath.split("/"));
    void stat(local).then(
      (info) => (info.isFile() && info.size === sizeBytes ? local : null),
      () => null,
    ).then((path) => {
      if (mirrorChecks.size >= DRIVE_MIRROR_KEPT) mirrorChecks.delete(mirrorChecks.keys().next().value!);
      mirrorChecks.set(key, path);
      if (live) setFound({ key, path });
    });
    return () => {
      live = false;
    };
  }, [drivePath, key, known, sizeBytes]);
  if (!key) return null;
  if (known !== undefined) return known;
  return found?.key === key ? found.path : undefined;
};

/** A thumbnail as it stands: `done` once its job has ended, with `url` null when it made none. */
export type ThumbState = { url: string | null; done: boolean };
export const PENDING_THUMB: ThumbState = { url: null, done: false };

const useThumbState = (key: string | null, run: () => Promise<string | null>): ThumbState => {
  const [shown, setShown] = useState<{ key: string | null } & ThumbState>(() => {
    const thumb = key ? thumbs.get(key) : undefined;
    return { key, url: thumb?.done ? thumb.url : null, done: Boolean(thumb?.done) };
  });
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    if (!key) return;
    const thumb = request(key, () => runRef.current());
    const update = () => {
      if (thumb.done) setShown({ key, url: thumb.url, done: true });
    };
    thumb.listeners.add(update);
    update();
    return () => {
      thumb.listeners.delete(update);
      forgetOldest();
    };
  }, [key]);
  return shown.key === key ? shown : PENDING_THUMB;
};

/** Read a revision off the paint thread when a local photo enters the strip, not on every draw.
 * A close/reopen or recycling to another path cannot reuse the raster for the previous file. */
export function useLocalThumbnailRevision(path: string): string | null | undefined {
  const [measured, setMeasured] = useState<{ path: string; revision: string | null } | null>(null);
  useEffect(() => {
    let current = true;
    void stat(path, { bigint: true }).then(
      (info) => info.isFile() ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : null,
      () => null,
    ).then((revision) => { if (current) setMeasured({ path, revision }); });
    return () => { current = false; };
  }, [path]);
  return measured?.path === path ? measured.revision : undefined;
}

/** desktop-ui's `useStripThumbnail`; a local image needs none (the engine draws the file itself, cover-cropped). */
export const useStripThumbnail = (kind: StripThumbKind, filePath: string, wanted: boolean): string | null => useLocalThumbnailState(kind, filePath, wanted).url;

/** As `useStripThumbnail`, also saying when none is coming (so a tile can show the file's icon instead). */
export const useLocalThumbnailState = (kind: StripThumbKind, filePath: string, wanted: boolean): ThumbState => {
  const made = useThumbState(wanted && kind !== "image" ? keyOf(kind, filePath) : null, () => (kind === "pdf" ? pdfThumb(filePath) : videoThumb(filePath)));
  return wanted && kind === "image" ? { url: filePath, done: true } : made;
};

/**
 * The version a paired computer's Drive names for its file now (its `drive.fileUrl`): undefined
 * while asking, null when that computer can't be reached or has no such file.
 */
const usePeerDriveVersion = (drivePath: string | null, owner: string | null): string | null | undefined => {
  const key = drivePath && owner ? `${owner}\0${drivePath}` : null;
  const [known, setKnown] = useState<{ key: string; version: string | null } | null>(null);
  useEffect(() => {
    if (!key || !drivePath || !owner) return;
    let live = true;
    void driveFileLink(drivePath, owner).then(
      (link) => {
        if (live) setKnown({ key, version: link.version || null });
      },
      () => {
        if (live) setKnown({ key, version: null });
      },
    );
    return () => {
      live = false;
    };
  }, [drivePath, key, owner]);
  if (!key || !drivePath || !owner) return null;
  if (known?.key === key) return known.version;
  return peekDriveFileLink(drivePath, owner)?.version ?? undefined;
};

/** `owner`: the file is in that paired computer's own Drive (its chat), not the account's. */
export const useDriveStripThumbnail = (kind: StripThumbKind, drivePath: string, wanted: boolean, owner: string | null = null): string | null =>
  useDriveThumbnailState(kind, drivePath, wanted, owner).url;

/** As `useDriveStripThumbnail`, also saying when none is coming (so a tile can show the file's icon instead). */
export const useDriveThumbnailState = (kind: StripThumbKind, drivePath: string, wanted: boolean, owner: string | null = null): ThumbState => {
  const accountVersion = useDriveFileVersion(wanted && !owner ? drivePath : null);
  const peerVersion = usePeerDriveVersion(wanted && owner ? drivePath : null, owner);
  const key = !wanted
    ? null
    : owner
      ? peerVersion
        ? peerDriveKeyOf(kind, owner, drivePath, peerVersion)
        : null
      : accountVersion !== null
        ? driveKeyOf(kind, drivePath, accountVersion ?? "")
        : null;
  return useThumbState(key, () => driveThumb(kind, drivePath, owner, owner ? (peerVersion ?? "") : (accountVersion ?? "")));
};

/** Height over width of a `data:image/png` thumbnail, from its IHDR. */
export const pngAspect = (url: string): number | null => {
  const head = url.startsWith("data:image/png;base64,") ? base64ToBytes(url.slice(22, 22 + 44)) : null;
  if (!head || head.length < 24) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? height / width : null;
};
