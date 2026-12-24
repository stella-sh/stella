import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { useEffect, useRef, useState } from "react";
import { isDrivePlaceholder } from "@stella/node-shared/shared/drive-placeholder";
import { useDriveFileVersion } from "@/features/cloud/drive-file-versions";
import { driveFileLink } from "@/features/cloud/CloudFileSource";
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

const videoThumb = async (filePath: string): Promise<string | null> => {
  const set = await window.desktop?.chatEvidence?.cards([filePath]);
  return set?.cards[0]?.thumbnail ?? null;
};

const pageRasterCommand = (filePath: string, dir: string): string[] | null => {
  if (process.platform === "darwin") return ["/usr/bin/qlmanage", "-t", "-s", String(PAGE_RASTER_PX), "-o", dir, filePath];
  if (process.platform === "linux") return ["pdftoppm", "-png", "-f", "1", "-l", "1", "-scale-to", String(PAGE_RASTER_PX), filePath, join(dir, "page")];
  return null;
};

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

const driveThumb = async (kind: StripThumbKind, drivePath: string): Promise<string | null> => {
  const host = window.desktop?.chatEvidence;
  // No evidence host (the web build): a picture draws from its own link; videos and PDFs keep their icon.
  if (!host?.driveCards) return kind === "image" ? (await driveFileLink(drivePath)).url : null;
  const link = await driveFileLink(drivePath);
  // Drive's evidence cards make no still for a PDF: its first page is drawn here from a downloaded copy, as a local one is.
  if (kind === "pdf") return link.sizeBytes > 0 && link.sizeBytes <= DRIVE_PDF_MAX_BYTES ? await drivePdfThumb(link.url) : null;
  const [card] = await host.driveCards([{ drivePath: link.path, url: link.url, sizeBytes: link.sizeBytes, contentType: link.contentType, version: link.version }]);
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
// there with the size the Drive lists (and not a placeholder for one kept online only) is that file, so its still is drawn from disk: no download, full detail.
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
    if (!window.desktop?.chatEvidence || drivePath.split("/").some((part) => part === ".." || part === "")) {
      mirrorChecks.set(key, null);
      setFound({ key, path: null });
      return;
    }
    let live = true;
    const local = join(driveMirrorRoot(), ...drivePath.split("/"));
    void stat(local).then(
      // A file kept online only stands there as a placeholder: not a copy.
      async (info) => (info.isFile() && info.size === sizeBytes && !(await isDrivePlaceholder(local, info)) ? local : null),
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

export const useStripThumbnail = (kind: StripThumbKind, filePath: string, wanted: boolean): string | null => useLocalThumbnailState(kind, filePath, wanted).url;

export const useDriveStripThumbnail = (kind: StripThumbKind, drivePath: string, wanted: boolean): string | null => useDriveThumbnailState(kind, drivePath, wanted).url;

/** As `useDriveStripThumbnail`, also saying when none is coming (so a tile can show the file's icon instead). */
export const useDriveThumbnailState = (kind: StripThumbKind, drivePath: string, wanted: boolean): ThumbState => {
  const version = useDriveFileVersion(wanted ? drivePath : null);
  return useThumbState(wanted && version !== null ? driveKeyOf(kind, drivePath, version ?? "") : null, () => driveThumb(kind, drivePath));
};

/** As `useStripThumbnail`; a local picture is ready at once (the engine draws the file itself). */
export const useLocalThumbnailState = (kind: StripThumbKind, filePath: string, wanted: boolean): ThumbState => {
  const made = useThumbState(wanted && kind !== "image" ? keyOf(kind, filePath) : null, () => (kind === "pdf" ? pdfThumb(filePath) : videoThumb(filePath)));
  return wanted && kind === "image" ? { url: filePath, done: true } : made;
};

export const pngAspect = (url: string): number | null => {
  const head = url.startsWith("data:image/png;base64,") ? base64ToBytes(url.slice(22, 22 + 44)) : null;
  if (!head || head.length < 24) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? height / width : null;
};
