// Shrinks a picked image off the host thread for Stella Views (`stella.pickFile` previews and
// `keepFile({ imageSize })`): decode with photon, turn it upright by its EXIF orientation, scale its
// long edge down and encode JPEG (PNG for images that may be see-through). Small images pass as they are.

import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { applyExifOrientation } from "@stella/node-shared/shared/exif-orientation";

type Photon = typeof import("@silvia-odwyer/photon-node");

declare const self: Worker;

/**
 * `cropHeight`: keep only the top this many pixels first (a view's picture, ui/views/ViewShots.tsx); the result is
 * then always re-encoded. `trim`: before that, cut the plain background off the bottom: keep down to the lowest row
 * that differs from the top-left pixel, plus `pad`, and at least `minHeight` (pixels of the image as it is).
 * `fitWidth`: scale it down to this width instead of by its long edge.
 * `outPath`: write encoded bytes directly to this path (mode 0o600) instead of base64-encoding over postMessage.
 */
export type ImageJob = { id: number; path?: string; base64?: string; longEdge: number; quality: number; type: string; cropHeight?: number; trim?: { pad: number; minHeight: number }; fitWidth?: number; outPath?: string };
/** `width`/`height`: what was encoded; `fullWidth`/`fullHeight`: the image itself, upright; `drawnBottom`: with `trim`, the lowest drawn row + 1. */
export type ImageResult = { id: number; ok: true; width: number; height: number; fullWidth: number; fullHeight: number; type: string; base64: string; drawnBottom?: number } | { id: number; ok: false; error: string };

/** The lowest row (+1) with a pixel that isn't the background (the top-left pixel), or 0 for a blank image. */
const drawnBottom = (rgba: Uint8Array, width: number, height: number): number => {
  if (width <= 0 || height <= 0 || rgba.length < 4) return 0;
  const r = rgba[0]!;
  const g = rgba[1]!;
  const b = rgba[2]!;
  // Fast 32-bit skip when the pixel is bit-identical to the top-left RGBA background (99%+ of blank margin pixels).
  if ((rgba.byteOffset & 3) === 0 && (rgba.byteLength & 3) === 0) {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
    const bg32 = u32[0]!;
    for (let y = height - 1; y >= 0; y--) {
      const rowStart = y * width;
      const rowEnd = rowStart + width;
      for (let p = rowStart; p < rowEnd; p++) {
        if (u32[p] === bg32) continue;
        const i = p << 2;
        const dr = rgba[i]! - r;
        const dg = rgba[i + 1]! - g;
        const db = rgba[i + 2]! - b;
        if ((dr < 0 ? -dr : dr) + (dg < 0 ? -dg : dg) + (db < 0 ? -db : db) > 18) return y + 1;
      }
    }
    return 0;
  }
  const stride = width * 4;
  for (let y = height - 1; y >= 0; y--) {
    let i = y * stride;
    const end = i + stride;
    for (; i < end; i += 4) {
      const dr = rgba[i]! - r;
      const dg = rgba[i + 1]! - g;
      const db = rgba[i + 2]! - b;
      if ((dr < 0 ? -dr : dr) + (dg < 0 ? -dg : dg) + (db < 0 ? -db : db) > 18) return y + 1;
    }
  }
  return 0;
};

let photon: Photon | null = null;
const load = (): Photon => (photon ??= createRequire(path.join(import.meta.dir, "../../package.json"))("@silvia-odwyer/photon-node") as Photon);

/** Types that can hold transparency, kept as PNG when shrunk. */
const ALPHA = new Set(["image/png", "image/gif", "image/webp"]);
/** An image at most this big that needs no shrinking is passed through untouched. */
const PASS_BYTES = 320 * 1024;

self.onmessage = (e: MessageEvent<ImageJob>) => {
  const job = e.data;
  try {
    const bytes: Uint8Array = job.path ? readFileSync(job.path) : Buffer.from(job.base64 ?? "", "base64");
    const p = load();
    let image = p.PhotonImage.new_from_byteslice(bytes);
    let drawn: number | undefined;
    let cropHeight = job.cropHeight;
    if (job.trim) {
      drawn = drawnBottom(image.get_raw_pixels(), image.get_width(), image.get_height());
      const keep = Math.max(job.trim.minHeight, drawn + job.trim.pad);
      cropHeight = Math.min(cropHeight ?? keep, keep);
    }
    if (cropHeight && cropHeight < image.get_height()) {
      const cropped = p.crop(image, 0, 0, image.get_width(), Math.max(1, Math.round(cropHeight)));
      image.free();
      image = cropped;
    }
    const w = image.get_width();
    const h = image.get_height();
    const scale = Math.min(1, job.fitWidth ? job.fitWidth / Math.max(w, 1) : job.longEdge / Math.max(w, h, 1));
    if (scale < 1) {
      const resized = p.resize(image, Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)), p.SamplingFilter.Lanczos3);
      image.free();
      image = resized;
    }
    // Only JPEG files carry EXIF APP1 orientation headers (0xFF 0xD8 SOI).
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      const upright = applyExifOrientation(p, image, bytes);
      if (upright !== image) image.free();
      image = upright;
    }
    const width = image.get_width();
    const height = image.get_height();
    const turned = (width > height) !== (w > h) && w !== h;
    const fullWidth = turned ? h : w;
    const fullHeight = turned ? w : h;
    let type: string;
    let out: Uint8Array;
    // PNG and GIF carry no EXIF turn, so small ones pass as they are (keeping transparency and animation).
    if (scale === 1 && !cropHeight && bytes.length <= PASS_BYTES && (job.type === "image/png" || job.type === "image/gif")) {
      type = job.type || "image/jpeg";
      out = bytes;
    } else if (ALPHA.has(job.type)) {
      const png = image.get_bytes();
      if (png.length <= PASS_BYTES * 1.5) {
        type = "image/png";
        out = png;
      } else {
        type = "image/jpeg";
        out = image.get_bytes_jpeg(Math.round(job.quality * 100));
      }
    } else {
      type = "image/jpeg";
      out = image.get_bytes_jpeg(Math.round(job.quality * 100));
    }
    image.free();
    let base64 = "";
    if (job.outPath) writeFileSync(job.outPath, out, { mode: 0o600 });
    else base64 = Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("base64");
    self.postMessage({ id: job.id, ok: true, width, height, fullWidth, fullHeight, type, base64, ...(drawn !== undefined ? { drawnBottom: drawn } : {}) } satisfies ImageResult);
  } catch (error) {
    self.postMessage({ id: job.id, ok: false, error: error instanceof Error ? error.message : String(error) } satisfies ImageResult);
  }
};
