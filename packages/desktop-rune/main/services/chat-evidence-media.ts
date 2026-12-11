import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { nativeImage, type NativeImage } from "../../host/platform/index.ts";
import { naturalImageSize } from "../../host/platform/encoded-image-size.ts";
import { EVIDENCE_PEAK_COUNT } from "@stella/contracts/chat-evidence";
import { readZipEntries } from "@stella/node-shared/shared/zip";
import { offscreenAudioPeaks } from "./offscreen-media-probe.js";
import { offscreenMediaDurationMs, offscreenVideoPoster } from "../../host/services/media-probe.ts";

const IS_MAC = process.platform === "darwin";
const PROBE_TIMEOUT_MS = 20_000;
const CSV_READ_CAP_BYTES = 512 * 1024;
const CSV_ROW_COUNT_CAP_BYTES = 32 * 1024 * 1024;
const CSV_COUNT_CHUNK_BYTES = 1024 * 1024;
const CSV_PREVIEW_ROWS = 4;
const CSV_PREVIEW_COLUMNS = 6;
const PEAK_SAMPLE_RATE = 8000;
const OFFSCREEN_AUDIO_MAX_BYTES = 48 * 1024 * 1024;
const IMAGE_HEADER_READ_BYTES = 64 * 1024;
const PDF_SCAN_CHUNK_BYTES = 256 * 1024;
const PDF_SCAN_MAX_BYTES = 64 * 1024 * 1024;
const PDF_TAIL_READ_BYTES = 64 * 1024;
const PDF_XREF_WINDOW_BYTES = 256 * 1024;
const PDF_OBJ_READ_BYTES = 8 * 1024;
const EXTREME_ASPECT_MAX_PIXELS = 4_000_000;
const WAV_STREAM_CHUNK_BYTES = 256 * 1024;
const MAX_FFMPEG_PCM_BUFFER_BYTES = 4 * 1024 * 1024;

type RunResult = { code: number; stdout: string; stderr: string };

const run = (
  command: string,
  args: string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<RunResult> =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        resolve({
          code: error ? 1 : 0,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });

let ffmpegPathPromise: Promise<string | null> | null = null;

const resolveFfmpeg = (): Promise<string | null> => {
  ffmpegPathPromise ??= (async () => {
    const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
    const candidates = [
      "/opt/homebrew/bin/ffmpeg",
      "/usr/local/bin/ffmpeg",
      "/usr/bin/ffmpeg",
      ...(process.env.PATH?.split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, exe)) ?? []),
    ];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        continue;
      }
    }
    if (process.platform !== "win32") {
      const which = await run("/usr/bin/which", ["ffmpeg"], 4000);
      const found = which.stdout.trim();
      return which.code === 0 && found ? found : null;
    }
    return null;
  })();
  return ffmpegPathPromise;
};

let pdfinfoPathPromise: Promise<string | null> | null = null;

const resolvePdfinfo = (): Promise<string | null> => {
  pdfinfoPathPromise ??= (async () => {
    const exe = process.platform === "win32" ? "pdfinfo.exe" : "pdfinfo";
    const candidates = [
      "/opt/homebrew/bin/pdfinfo",
      "/usr/local/bin/pdfinfo",
      "/usr/bin/pdfinfo",
      ...(process.env.PATH?.split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, exe)) ?? []),
    ];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        continue;
      }
    }
    return null;
  })();
  return pdfinfoPathPromise;
};

const scratchDir = async (): Promise<string> => {
  const dir = path.join(os.tmpdir(), `stella-evidence-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
};

const discard = (dir: string) => {
  void fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
};

export const coverCropToDataUrl = (
  image: NativeImage,
  boxWidth: number,
  boxHeight: number,
): string | null => {
  if (image.isEmpty()) return null;
  const size = image.getSize();
  if (size.width <= 0 || size.height <= 0) return null;
  const scale = Math.max(boxWidth / size.width, boxHeight / size.height);
  const scaledWidth = Math.max(boxWidth, Math.ceil(size.width * scale));
  const scaledHeight = Math.max(boxHeight, Math.ceil(size.height * scale));
  const scaled = image.resize({
    width: scaledWidth,
    height: scaledHeight,
    quality: "good",
  });
  const cropped = scaled.crop({
    x: Math.max(0, Math.floor((scaledWidth - boxWidth) / 2)),
    y: Math.max(0, Math.floor((scaledHeight - boxHeight) / 2)),
    width: Math.min(boxWidth, scaledWidth),
    height: Math.min(boxHeight, scaledHeight),
  });
  const jpeg = cropped.toJPEG(78);
  if (jpeg.byteLength === 0) return null;
  return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
};

const bunImageCoverToDataUrl = async (
  source: string | Uint8Array,
  boxWidth: number,
  boxHeight: number,
): Promise<{ thumbnail: string; dimensions: { width: number; height: number } } | null> => {
  if (typeof Bun?.Image !== "function") return null;
  try {
    const probe = new Bun.Image(source);
    const meta = await probe.metadata();
    if (!(meta.width > 0 && meta.height > 0)) return null;
    const dimensions = { width: meta.width, height: meta.height };
    const coverScale = Math.max(boxWidth / meta.width, boxHeight / meta.height);
    const scale = Math.min(1, coverScale);
    const scaledWidth = Math.max(1, Math.round(meta.width * scale));
    const scaledHeight = Math.max(1, Math.round(meta.height * scale));
    const extremeAspect = scaledWidth > boxWidth * 2 || scaledHeight > boxHeight * 2;
    if (!extremeAspect) {
      const pipeline =
        scale < 1
          ? new Bun.Image(source).resize(scaledWidth, scaledHeight, { fit: "fill" })
          : new Bun.Image(source);
      const thumbnail = await pipeline.jpeg({ quality: 78 }).dataurl();
      return thumbnail ? { thumbnail, dimensions } : null;
    }
    // Extreme aspect ratio (e.g. 800x16000 tall screenshot or wide panorama):
    // ALWAYS preserve exact source aspect ratio (never clamp a single axis independently), then center-crop to boxWidth x boxHeight.
    const targetPixels = scaledWidth * scaledHeight;
    if (targetPixels <= EXTREME_ASPECT_MAX_PIXELS) {
      const shrunkPng = await (scale < 1
        ? new Bun.Image(source).resize(scaledWidth, scaledHeight, { fit: "fill" })
        : new Bun.Image(source)
      )
        .png({ compressionLevel: 1 })
        .bytes();
      const image = nativeImage.createFromBuffer(shrunkPng);
      const size = image.getSize();
      const cropped = image.crop({
        x: Math.max(0, Math.floor((size.width - boxWidth) / 2)),
        y: Math.max(0, Math.floor((size.height - boxHeight) / 2)),
        width: Math.min(boxWidth, size.width),
        height: Math.min(boxHeight, size.height),
      });
      const jpeg = cropped.toJPEG(78);
      if (jpeg.byteLength === 0) return null;
      return { thumbnail: `data:image/jpeg;base64,${jpeg.toString("base64")}`, dimensions };
    }
    // Pathological strip exceeding EXTREME_ASPECT_MAX_PIXELS even at coverScale: fall back to proportional Photon cover-crop.
    const bytes = typeof source === "string" ? await fs.readFile(source) : source;
    const thumbnail = coverCropToDataUrl(nativeImage.createFromBuffer(bytes), boxWidth, boxHeight);
    return thumbnail ? { thumbnail, dimensions } : null;
  } catch {
    return null;
  }
};

export const imageDimensions = async (
  filePath: string,
): Promise<{ width: number; height: number } | null> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const head = Buffer.allocUnsafe(IMAGE_HEADER_READ_BYTES);
    const { bytesRead } = await handle.read(head, 0, IMAGE_HEADER_READ_BYTES, 0);
    if (bytesRead > 0) {
      const parsed = naturalImageSize(head.subarray(0, bytesRead));
      if (parsed && parsed.width > 0 && parsed.height > 0) {
        return { width: Math.round(parsed.width), height: Math.round(parsed.height) };
      }
    }
  } catch {
    // Fall through to metadata probe below.
  } finally {
    await handle?.close().catch(() => undefined);
  }
  if (typeof Bun?.Image === "function") {
    try {
      const meta = await new Bun.Image(filePath).metadata();
      if (meta.width > 0 && meta.height > 0) {
        return { width: meta.width, height: meta.height };
      }
    } catch {
      // Fall through.
    }
  }
  if (IS_MAC) {
    const probed = await run("/usr/bin/sips", [
      "-g",
      "pixelWidth",
      "-g",
      "pixelHeight",
      filePath,
    ]);
    const width = Number(/pixelWidth:\s*(\d+)/.exec(probed.stdout)?.[1] ?? "");
    const height = Number(/pixelHeight:\s*(\d+)/.exec(probed.stdout)?.[1] ?? "");
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }
  return null;
};

export const rasterizeImageFileWithMeta = async (
  filePath: string,
  boxWidth: number,
  boxHeight: number,
): Promise<{ thumbnail: string; dimensions: { width: number; height: number } | null } | null> => {
  const fast = await bunImageCoverToDataUrl(filePath, boxWidth, boxHeight);
  if (fast) return fast;
  const bytes = await fs.readFile(filePath).catch(() => null);
  if (bytes && bytes.byteLength > 0) {
    const direct = nativeImage.createFromBuffer(bytes);
    if (!direct.isEmpty()) {
      const size = direct.getSize();
      const thumbnail = coverCropToDataUrl(direct, boxWidth, boxHeight);
      if (thumbnail) {
        return {
          thumbnail,
          dimensions: size.width > 0 && size.height > 0 ? size : null,
        };
      }
    }
  }
  if (!IS_MAC) return null;
  const dir = await scratchDir();
  try {
    const converted = path.join(dir, "converted.png");
    const result = await run("/usr/bin/sips", [
      "-s",
      "format",
      "png",
      filePath,
      "--out",
      converted,
    ]);
    if (result.code !== 0) return null;
    const convertedFast = await bunImageCoverToDataUrl(converted, boxWidth, boxHeight);
    if (convertedFast) return convertedFast;
    const image = nativeImage.createFromPath(converted);
    const size = image.getSize();
    const thumbnail = coverCropToDataUrl(image, boxWidth, boxHeight);
    return thumbnail
      ? { thumbnail, dimensions: size.width > 0 && size.height > 0 ? size : null }
      : null;
  } finally {
    discard(dir);
  }
};

export const rasterizeImageBufferWithMeta = async (
  bytes: Uint8Array,
  boxWidth: number,
  boxHeight: number,
): Promise<{ thumbnail: string; dimensions: { width: number; height: number } | null } | null> => {
  const fast = await bunImageCoverToDataUrl(bytes, boxWidth, boxHeight);
  if (fast) return fast;
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return null;
  const size = image.getSize();
  const thumbnail = coverCropToDataUrl(image, boxWidth, boxHeight);
  return thumbnail
    ? { thumbnail, dimensions: size.width > 0 && size.height > 0 ? size : null }
    : null;
};

export const rasterizeImageFile = async (
  filePath: string,
  boxWidth: number,
  boxHeight: number,
): Promise<string | null> => {
  const result = await rasterizeImageFileWithMeta(filePath, boxWidth, boxHeight);
  return result?.thumbnail ?? null;
};

export const quickLookRaster = async (
  filePath: string,
  boxWidth: number,
  boxHeight: number,
): Promise<string | null> => {
  if (!IS_MAC) return null;
  const dir = await scratchDir();
  try {
    const requested = Math.max(boxWidth, boxHeight) * 2;
    const result = await run(
      "/usr/bin/qlmanage",
      ["-t", "-s", String(requested), "-o", dir, filePath],
      PROBE_TIMEOUT_MS,
    );
    if (result.code !== 0 && !result.stdout.includes("produced")) return null;
    const entries = await fs.readdir(dir);
    const produced = entries.find((entry) => entry.toLowerCase().endsWith(".png"));
    if (!produced) return null;
    const producedPath = path.join(dir, produced);
    const fast = await bunImageCoverToDataUrl(producedPath, boxWidth, boxHeight);
    if (fast) return fast.thumbnail;
    const image = nativeImage.createFromPath(producedPath);
    return coverCropToDataUrl(image, boxWidth, boxHeight);
  } catch {
    return null;
  } finally {
    discard(dir);
  }
};

export const videoPosterRaster = async (
  filePath: string,
  boxWidth: number,
  boxHeight: number,
): Promise<string | null> => {
  const offscreen = await offscreenVideoPoster(filePath, boxWidth, boxHeight);
  if (offscreen) return offscreen;
  const ffmpeg = await resolveFfmpeg();
  if (ffmpeg) {
    const dir = await scratchDir();
    try {
      const frame = path.join(dir, "poster.png");
      const result = await run(
        ffmpeg,
        ["-y", "-ss", "0.6", "-i", filePath, "-frames:v", "1", "-f", "image2", frame],
        PROBE_TIMEOUT_MS,
      );
      if (result.code === 0) {
        const fast = await bunImageCoverToDataUrl(frame, boxWidth, boxHeight);
        if (fast) return fast.thumbnail;
        const image = nativeImage.createFromPath(frame);
        const raster = coverCropToDataUrl(image, boxWidth, boxHeight);
        if (raster) return raster;
      }
    } finally {
      discard(dir);
    }
  }
  return await quickLookRaster(filePath, boxWidth, boxHeight);
};

export const remoteVideoPoster = async (
  url: string,
  boxWidth: number,
  boxHeight: number,
): Promise<{ thumbnail: string; durationMs: number | null } | null> => {
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) return null;
  const dir = await scratchDir();
  try {
    const frame = path.join(dir, "poster.png");
    const result = await run(
      ffmpeg,
      ["-y", "-ss", "0.6", "-i", url, "-frames:v", "1", "-f", "image2", frame],
      PROBE_TIMEOUT_MS,
    );
    if (result.code !== 0) return null;
    const fast = await bunImageCoverToDataUrl(frame, boxWidth, boxHeight);
    const thumbnail =
      fast?.thumbnail ??
      coverCropToDataUrl(nativeImage.createFromPath(frame), boxWidth, boxHeight);
    if (!thumbnail) return null;
    const matched = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(result.stderr);
    const durationMs = matched
      ? Math.round(
          (Number(matched[1]) * 3600 + Number(matched[2]) * 60 + Number(matched[3])) * 1000,
        )
      : null;
    return { thumbnail, durationMs: durationMs && durationMs > 0 ? durationMs : null };
  } finally {
    discard(dir);
  }
};

export const probeDurationMs = async (filePath: string): Promise<number | null> => {
  const offscreenDuration = await offscreenMediaDurationMs(filePath);
  if (offscreenDuration) return offscreenDuration;
  const ffmpeg = await resolveFfmpeg();
  if (ffmpeg) {
    const probe = await run(ffmpeg, ["-i", filePath], PROBE_TIMEOUT_MS);
    const matched = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr);
    if (matched) {
      const hours = Number(matched[1]);
      const minutes = Number(matched[2]);
      const seconds = Number(matched[3]);
      return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
    }
  }
  if (IS_MAC) {
    const metadata = await run("/usr/bin/mdls", [
      "-raw",
      "-name",
      "kMDItemDurationSeconds",
      filePath,
    ]);
    const seconds = Number(metadata.stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
  }
  return null;
};

const readPdfSlice = async (
  handle: Awaited<ReturnType<typeof fs.open>>,
  offset: number,
  length: number,
  fileSize: number,
): Promise<string> => {
  if (offset < 0 || offset >= fileSize || length <= 0) return "";
  const toRead = Math.min(length, fileSize - offset);
  const buf = Buffer.allocUnsafe(toRead);
  const { bytesRead } = await handle.read(buf, 0, toRead, offset);
  return buf.subarray(0, bytesRead).toString("latin1");
};

/**
 * Authoritative O(1) PDF page count from the active trailer -> xref (including /Prev incremental revisions) -> /Root -> /Pages -> /Count.
 * Returns null when the PDF uses compressed cross-reference/object streams (/XRef or /ObjStm) so callers fall through to pdfinfo.
 */
const readPdfPageCountFromXref = async (filePath: string): Promise<number | null> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 32) return null;
    const fileSize = stat.size;

    const tailStart = Math.max(0, fileSize - PDF_TAIL_READ_BYTES);
    const tail = await readPdfSlice(handle, tailStart, fileSize - tailStart, fileSize);
    const startXrefMatches = [...tail.matchAll(/startxref\s+(\d+)/g)];
    if (startXrefMatches.length === 0) return null;
    const firstXrefOffset = Number(startXrefMatches[startXrefMatches.length - 1]![1]);
    if (!Number.isFinite(firstXrefOffset) || firstXrefOffset < 0 || firstXrefOffset >= fileSize) {
      return null;
    }

    const objectOffsets = new Map<number, number>();
    let rootObjNum: number | null = null;
    let cursorOffset: number | null = firstXrefOffset;
    const visitedOffsets = new Set<number>();

    // Walk active xref and any /Prev incremental update sections (newest first, so first seen offset wins).
    for (let depth = 0; depth < 16 && cursorOffset !== null; depth += 1) {
      if (visitedOffsets.has(cursorOffset)) break;
      visitedOffsets.add(cursorOffset);
      const section = await readPdfSlice(handle, cursorOffset, PDF_XREF_WINDOW_BYTES, fileSize);
      if (!section.trimStart().startsWith("xref")) {
        // Compressed cross-reference stream (/Type /XRef) -> let pdfinfo handle it authoritatively.
        return null;
      }
      const trailerIndex = section.indexOf("trailer");
      if (trailerIndex < 0) return null;

      const xrefBody = section.slice(0, trailerIndex);
      const lines = xrefBody.split(/\r?\n/);
      let objId = -1;
      let remaining = 0;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line === "xref") continue;
        if (remaining > 0) {
          const entryMatch = /^(\d{10})\s+(\d{5})\s+([nf])/.exec(line);
          if (entryMatch) {
            if (entryMatch[3] === "n" && !objectOffsets.has(objId)) {
              objectOffsets.set(objId, Number(entryMatch[1]));
            }
            objId += 1;
            remaining -= 1;
            continue;
          }
        }
        const subMatch = /^(\d+)\s+(\d+)$/.exec(line);
        if (subMatch) {
          objId = Number(subMatch[1]);
          remaining = Number(subMatch[2]);
        }
      }

      const trailerText = section.slice(trailerIndex);
      if (rootObjNum === null) {
        const rootMatch = /\/Root\s+(\d+)\s+\d+\s+R/.exec(trailerText);
        if (rootMatch) rootObjNum = Number(rootMatch[1]);
      }
      const prevMatch = /\/Prev\s+(\d+)/.exec(trailerText);
      cursorOffset = prevMatch ? Number(prevMatch[1]) : null;
    }

    if (rootObjNum === null) return null;
    const rootOffset = objectOffsets.get(rootObjNum);
    if (rootOffset === undefined) return null;
    const rootText = await readPdfSlice(handle, rootOffset, PDF_OBJ_READ_BYTES, fileSize);
    const pagesMatch = /\/Pages\s+(\d+)\s+\d+\s+R/.exec(rootText);
    if (!pagesMatch) return null;
    const pagesOffset = objectOffsets.get(Number(pagesMatch[1]));
    if (pagesOffset === undefined) return null;
    const pagesText = await readPdfSlice(handle, pagesOffset, PDF_OBJ_READ_BYTES, fileSize);
    const countMatch = /\/Count\s+(\d+)/.exec(pagesText);
    if (!countMatch) return null;
    const count = Number(countMatch[1]);
    return Number.isFinite(count) && count > 0 ? count : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

const countPdfPagesFullStreaming = async (filePath: string): Promise<number | null> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    // Never truncate a larger PDF and return an undercount: omit pageCount if >64 MiB and xref/pdfinfo were unavailable.
    if (!stat.isFile() || stat.size > PDF_SCAN_MAX_BYTES) return null;
    const buffer = Buffer.allocUnsafe(PDF_SCAN_CHUNK_BYTES);
    const overlapSize = 32;
    let carry = "";
    let totalRead = 0;
    let count = 0;
    const re = /\/Type\s*\/Page(?![A-Za-z0-9_])/g;
    while (totalRead < stat.size) {
      const { bytesRead } = await handle.read(buffer, 0, PDF_SCAN_CHUNK_BYTES, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      const chunkText = buffer.subarray(0, bytesRead).toString("latin1");
      const combined = carry + chunkText;
      if (combined.includes("/ObjStm")) return null;
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(combined)) !== null) {
        if (match.index + match[0].length <= carry.length) continue;
        count += 1;
      }
      carry = combined.length > overlapSize ? combined.slice(combined.length - overlapSize) : combined;
      if (bytesRead < PDF_SCAN_CHUNK_BYTES) break;
    }
    return count > 0 ? count : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

export const probePageCount = async (filePath: string): Promise<number | null> => {
  if (IS_MAC) {
    const metadata = await run("/usr/bin/mdls", [
      "-raw",
      "-name",
      "kMDItemNumberOfPages",
      filePath,
    ]);
    const pages = Number(metadata.stdout.trim());
    if (Number.isFinite(pages) && pages > 0) return Math.round(pages);
  }
  if (path.extname(filePath).toLowerCase() !== ".pdf") return null;
  // 1. O(1) authoritative PDF trailer/xref /Root -> /Pages -> /Count (works on any file size, including >64 MiB & incremental updates).
  const xrefCount = await readPdfPageCountFromXref(filePath);
  if (xrefCount !== null) return xrefCount;
  // 2. Authoritative poppler pdfinfo for compressed /XRef or /ObjStm PDFs.
  const pdfinfo = await resolvePdfinfo();
  if (pdfinfo) {
    const result = await run(pdfinfo, [filePath], PROBE_TIMEOUT_MS);
    if (result.code === 0) {
      const pages = Number(/^Pages:\s*(\d+)/m.exec(result.stdout)?.[1] ?? "");
      if (Number.isFinite(pages) && pages > 0) return Math.round(pages);
    }
  }
  // 3. Full-file uncompressed fallback (never truncates; omits count if non-authoritative).
  return await countPdfPagesFullStreaming(filePath);
};

const findWaveDataChunk = (
  buffer: Buffer,
): { offset: number; length: number } | null => {
  if (buffer.length < 12 || buffer.toString("ascii", 0, 4) !== "RIFF") return null;
  let cursor = 12;
  while (cursor + 8 <= buffer.length) {
    const id = buffer.toString("ascii", cursor, cursor + 4);
    const size = buffer.readUInt32LE(cursor + 4);
    if (id === "data") {
      return {
        offset: cursor + 8,
        length: Math.min(size, buffer.length - cursor - 8),
      };
    }
    cursor += 8 + size + (size % 2);
  }
  return null;
};

const normalizePeaks = (rms: number[]): number[] => {
  let loudest = 0;
  for (let i = 0; i < rms.length; i += 1) {
    if (rms[i]! > loudest) loudest = rms[i]!;
  }
  if (loudest <= 0) return rms.map(() => 0);
  return rms.map((value) => Math.min(1, value / loudest));
};

const peaksFromPcm = (
  buffer: Buffer,
  offset: number,
  length: number,
  bucketCount: number,
): number[] => {
  const sampleCount = Math.floor(length / 2);
  if (sampleCount <= 0) return [];
  const buckets: number[] = [];
  const perBucket = Math.max(1, Math.floor(sampleCount / bucketCount));
  for (let bucket = 0; bucket < bucketCount; bucket += 1) {
    const start = bucket * perBucket;
    if (start >= sampleCount) break;
    const end = Math.min(sampleCount, start + perBucket);
    let total = 0;
    for (let index = start; index < end; index += 1) {
      const sample = buffer.readInt16LE(offset + index * 2) / 32768;
      total += sample * sample;
    }
    buckets.push(Math.sqrt(total / Math.max(1, end - start)));
  }
  return normalizePeaks(buckets);
};

/** Direct streaming RMS peak extractor for uncompressed PCM/float WAV files (avoids spawning ffmpeg or a BrowserWindow). */
const extractWavPeaksDirect = async (
  filePath: string,
): Promise<{ peaks: number[]; durationMs: number | null } | null> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 44) return null;
    const head = Buffer.allocUnsafe(Math.min(stat.size, 65536));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (
      bytesRead < 44 ||
      head[0] !== 0x52 || head[1] !== 0x49 || head[2] !== 0x46 || head[3] !== 0x46 ||
      head[8] !== 0x57 || head[9] !== 0x41 || head[10] !== 0x56 || head[11] !== 0x45
    ) {
      return null;
    }

    let audioFormat = 0;
    let channels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = -1;
    let dataSize = 0;

    let cursor = 12;
    while (cursor + 8 <= stat.size) {
      let id: string;
      let chunkSize: number;
      if (cursor + 8 <= bytesRead) {
        id = head.toString("ascii", cursor, cursor + 4);
        chunkSize = head.readUInt32LE(cursor + 4);
      } else {
        const hdr = Buffer.allocUnsafe(8);
        const r = await handle.read(hdr, 0, 8, cursor);
        if (r.bytesRead < 8) break;
        id = hdr.toString("ascii", 0, 4);
        chunkSize = hdr.readUInt32LE(4);
      }
      if (id === "fmt " && chunkSize >= 16) {
        const fmtBuf =
          cursor + 8 + 16 <= bytesRead
            ? head.subarray(cursor + 8, cursor + 8 + 16)
            : await (async () => {
                const b = Buffer.allocUnsafe(16);
                await handle!.read(b, 0, 16, cursor + 8);
                return b;
              })();
        audioFormat = fmtBuf.readUInt16LE(0);
        channels = fmtBuf.readUInt16LE(2);
        sampleRate = fmtBuf.readUInt32LE(4);
        bitsPerSample = fmtBuf.readUInt16LE(14);
      } else if (id === "data") {
        dataOffset = cursor + 8;
        dataSize = Math.min(chunkSize, Math.max(0, stat.size - dataOffset));
        break;
      }
      cursor += 8 + chunkSize + (chunkSize % 2);
    }

    const supported =
      (audioFormat === 1 && (bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32)) ||
      (audioFormat === 3 && bitsPerSample === 32);
    if (!supported || channels <= 0 || sampleRate <= 0 || dataOffset < 0 || dataSize <= 0) {
      return null;
    }

    const bytesPerSample = bitsPerSample / 8;
    const frameSize = bytesPerSample * channels;
    const totalFrames = Math.floor(dataSize / frameSize);
    if (totalFrames <= 0) return null;

    const bucketCount = Math.min(EVIDENCE_PEAK_COUNT, totalFrames);
    const perBucket = Math.max(1, Math.floor(totalFrames / bucketCount));
    const sumSq = new Float64Array(bucketCount);
    const counts = new Uint32Array(bucketCount);

    const chunkBytes = Math.max(frameSize, Math.floor(WAV_STREAM_CHUNK_BYTES / frameSize) * frameSize);
    const readBuf = Buffer.allocUnsafe(Math.min(dataSize, chunkBytes));
    let filePos = dataOffset;
    let remaining = totalFrames * frameSize;
    let frameIndex = 0;

    while (remaining > 0) {
      const toRead = Math.min(remaining, readBuf.length);
      const aligned = Math.floor(toRead / frameSize) * frameSize;
      if (aligned <= 0) break;
      const { bytesRead: n } = await handle.read(readBuf, 0, aligned, filePos);
      if (n < frameSize) break;
      const frames = Math.floor(n / frameSize);
      for (let f = 0; f < frames; f += 1) {
        const bucket = Math.floor(frameIndex / perBucket);
        frameIndex += 1;
        if (bucket >= bucketCount) break;
        const frameOff = f * frameSize;
        // Read channel 0 (matches WebAudio buffer.getChannelData(0)) or mono sample directly
        let sample: number;
        if (audioFormat === 1 && bitsPerSample === 16) {
          sample = readBuf.readInt16LE(frameOff) / 32768;
        } else if (audioFormat === 1 && bitsPerSample === 8) {
          sample = (readBuf[frameOff]! - 128) / 128;
        } else if (audioFormat === 1 && bitsPerSample === 24) {
          let v = readBuf[frameOff]! | (readBuf[frameOff + 1]! << 8) | (readBuf[frameOff + 2]! << 16);
          if (v & 0x800000) v |= ~0xffffff;
          sample = v / 8388608;
        } else if (audioFormat === 1 && bitsPerSample === 32) {
          sample = readBuf.readInt32LE(frameOff) / 2147483648;
        } else {
          sample = readBuf.readFloatLE(frameOff);
        }
        sumSq[bucket] += sample * sample;
        counts[bucket] += 1;
      }
      filePos += frames * frameSize;
      remaining -= frames * frameSize;
      if (frameIndex >= bucketCount * perBucket) break;
    }

    const rms: number[] = [];
    for (let b = 0; b < bucketCount; b += 1) {
      rms.push(counts[b]! > 0 ? Math.sqrt(sumSq[b]! / counts[b]!) : 0);
    }
    const peaks = normalizePeaks(rms);
    const durationMs = Math.round((totalFrames / sampleRate) * 1000);
    return { peaks, durationMs: durationMs > 0 ? durationMs : null };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

/** Stream mono 8kHz s16le PCM directly from ffmpeg stdout (no temp files, bounded memory). */
const extractFfmpegPeaksStreaming = (
  ffmpeg: string,
  filePath: string,
): Promise<{ peaks: number[]; durationMs: number | null } | null> =>
  new Promise((resolve) => {
    const child = spawn(
      ffmpeg,
      [
        "-v",
        "error",
        "-i",
        filePath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(PEAK_SAMPLE_RATE),
        "-f",
        "s16le",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );

    let settled = false;
    const finish = (value: { peaks: number[]; durationMs: number | null } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, PROBE_TIMEOUT_MS);

    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let totalSamples = 0;
    // Fallback streaming ring of fixed block energies when audio exceeds MAX_FFMPEG_PCM_BUFFER_BYTES (~4 min)
    let streamingMode = false;
    let blockSamples = 64;
    let blocks: number[] = [];
    let curSumSq = 0;
    let curCount = 0;
    let leftover: number | null = null;

    const feedStreaming = (buf: Buffer) => {
      let i = 0;
      if (leftover !== null && buf.length > 0) {
        const raw = leftover | (buf[0]! << 8);
        const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
        const s = signed / 32768;
        curSumSq += s * s;
        curCount += 1;
        totalSamples += 1;
        leftover = null;
        i = 1;
        if (curCount >= blockSamples) {
          blocks.push(curSumSq / curCount);
          curSumSq = 0;
          curCount = 0;
        }
      }
      for (; i + 1 < buf.length; i += 2) {
        const s = buf.readInt16LE(i) / 32768;
        curSumSq += s * s;
        curCount += 1;
        totalSamples += 1;
        if (curCount >= blockSamples) {
          blocks.push(curSumSq / curCount);
          curSumSq = 0;
          curCount = 0;
          if (blocks.length >= 4096) {
            const compacted: number[] = [];
            for (let k = 0; k + 1 < blocks.length; k += 2) {
              compacted.push((blocks[k]! + blocks[k + 1]!) * 0.5);
            }
            blocks = compacted;
            blockSamples *= 2;
          }
        }
      }
      if (i < buf.length) leftover = buf[i]!;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (!streamingMode && bufferedBytes + chunk.length <= MAX_FFMPEG_PCM_BUFFER_BYTES) {
        chunks.push(chunk);
        bufferedBytes += chunk.length;
        return;
      }
      if (!streamingMode) {
        streamingMode = true;
        for (const prev of chunks) feedStreaming(prev);
        chunks.length = 0;
      }
      feedStreaming(chunk);
    });

    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      if (!streamingMode) {
        const pcm = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
        const peaks = peaksFromPcm(pcm, 0, pcm.length, EVIDENCE_PEAK_COUNT);
        if (peaks.length === 0) {
          finish(null);
          return;
        }
        const durationMs = Math.round((pcm.length / 2 / PEAK_SAMPLE_RATE) * 1000);
        finish({ peaks, durationMs: durationMs > 0 ? durationMs : null });
        return;
      }
      if (curCount > 0) blocks.push(curSumSq / curCount);
      if (blocks.length === 0) {
        finish(null);
        return;
      }
      const bucketCount = Math.min(EVIDENCE_PEAK_COUNT, blocks.length);
      const perBucket = Math.max(1, Math.floor(blocks.length / bucketCount));
      const rms: number[] = [];
      for (let b = 0; b < bucketCount; b += 1) {
        const start = b * perBucket;
        const end = Math.min(blocks.length, start + perBucket);
        let total = 0;
        for (let idx = start; idx < end; idx += 1) total += blocks[idx]!;
        rms.push(Math.sqrt(total / Math.max(1, end - start)));
      }
      const durationMs = Math.round((totalSamples / PEAK_SAMPLE_RATE) * 1000);
      finish({ peaks: normalizePeaks(rms), durationMs: durationMs > 0 ? durationMs : null });
    });
  });

export const extractAudioPeaks = async (
  filePath: string,
): Promise<{ peaks: number[]; durationMs: number | null } | null> => {
  // Fast direct WAV parser (0 process spawns, 0 hidden browser windows, O(1) memory).
  if (path.extname(filePath).toLowerCase() === ".wav") {
    const direct = await extractWavPeaksDirect(filePath);
    if (direct) return direct;
  }

  // Prefer streaming ffmpeg directly to stdout (avoids spawning a hidden BrowserWindow or writing temp WAVs).
  const ffmpeg = await resolveFfmpeg();
  if (ffmpeg) {
    const streamed = await extractFfmpegPeaksStreaming(ffmpeg, filePath);
    if (streamed) return streamed;
  }

  if (IS_MAC) {
    const dir = await scratchDir();
    try {
      const wav = path.join(dir, "mono.wav");
      const result = await run(
        "/usr/bin/afconvert",
        [
          "-f",
          "WAVE",
          "-d",
          `LEI16@${PEAK_SAMPLE_RATE}`,
          "-c",
          "1",
          filePath,
          wav,
        ],
        PROBE_TIMEOUT_MS,
      );
      if (result.code === 0) {
        const buffer = await fs.readFile(wav);
        const chunk = findWaveDataChunk(buffer);
        if (chunk) {
          const peaks = peaksFromPcm(buffer, chunk.offset, chunk.length, EVIDENCE_PEAK_COUNT);
          if (peaks.length > 0) {
            const durationMs = Math.round((chunk.length / 2 / PEAK_SAMPLE_RATE) * 1000);
            return { peaks, durationMs: durationMs > 0 ? durationMs : null };
          }
        }
      }
    } catch {
      // Fall through to offscreen probe.
    } finally {
      discard(dir);
    }
  }

  const stats = await fs.stat(filePath).catch(() => null);
  if ((stats?.size ?? 0) <= OFFSCREEN_AUDIO_MAX_BYTES) {
    return await offscreenAudioPeaks(filePath);
  }
  return null;
};

const splitCsvLine = (line: string, separator: string): string[] => {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quoted) {
      if (character === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
      continue;
    }
    if (character === separator) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
};

const countNewlinesIn = (buffer: Buffer, length: number): number => {
  let newlines = 0;
  for (let index = 0; index < length; index += 1) {
    if (buffer[index] === 0x0a) newlines += 1;
  }
  return newlines;
};

export const readTablePreview = async (
  filePath: string,
): Promise<{
  columns: string[];
  rows: string[][];
  totalRows: number;
  totalColumns: number;
} | null> => {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.allocUnsafe(CSV_READ_CAP_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, CSV_READ_CAP_BYTES, 0);
    if (bytesRead === 0) return null;
    const text = buffer.subarray(0, bytesRead).toString("utf-8");
    const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length === 0) return null;
    const separator = path.extname(filePath).toLowerCase() === ".tsv" ? "\t" : ",";
    const header = splitCsvLine(lines[0] ?? "", separator);
    const rows = lines
      .slice(1, 1 + CSV_PREVIEW_ROWS)
      .map((line) => splitCsvLine(line, separator));
    const totalColumns = header.length;

    // Reuse the already-read initial buffer and open handle instead of reopening & rereading from byte 0.
    let newlines = countNewlinesIn(buffer, bytesRead);
    let lastByte = buffer[bytesRead - 1] ?? 0;
    let totalRead = bytesRead;

    if (bytesRead === CSV_READ_CAP_BYTES) {
      const chunk = Buffer.allocUnsafe(CSV_COUNT_CHUNK_BYTES);
      while (totalRead < CSV_ROW_COUNT_CAP_BYTES) {
        const toRead = Math.min(CSV_COUNT_CHUNK_BYTES, CSV_ROW_COUNT_CAP_BYTES - totalRead);
        const next = await handle.read(chunk, 0, toRead, totalRead);
        if (next.bytesRead === 0) break;
        newlines += countNewlinesIn(chunk, next.bytesRead);
        lastByte = chunk[next.bytesRead - 1] ?? lastByte;
        totalRead += next.bytesRead;
        if (next.bytesRead < toRead) break;
      }
    }
    const trailing = lastByte === 0x0a ? 0 : 1;
    const totalRows = Math.max(0, newlines + trailing - 1);

    return {
      columns: header.slice(0, CSV_PREVIEW_COLUMNS),
      rows: rows.map((row) => row.slice(0, CSV_PREVIEW_COLUMNS)),
      totalRows: Math.max(totalRows, rows.length),
      totalColumns,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

export const archiveEntryExtensions = async (
  filePath: string,
): Promise<string[] | null> => {
  if (path.extname(filePath).toLowerCase() !== ".zip") return null;
  try {
    const entries = await readZipEntries(filePath);
    return entries
      .filter((entry) => !entry.directory)
      .map((entry) => path.extname(entry.name));
  } catch {
    return null;
  }
};

export const folderEntryExtensions = async (
  dirPath: string,
): Promise<string[]> => {
  const extensions: string[] = [];
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > 3 || extensions.length > 2000) return;
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), depth + 1);
      } else {
        extensions.push(path.extname(entry.name));
      }
    }
  };
  try {
    await walk(dirPath, 0);
  } catch {
    return extensions;
  }
  return extensions;
};
