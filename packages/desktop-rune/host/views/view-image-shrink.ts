import { readFileSync, statSync, writeFileSync } from "node:fs";
import type { EngineNative } from "@stella/node-shared/shared/engine-native";

export type ImageJob = { id: number; path?: string; base64?: string; longEdge: number; quality: number; type: string; cropHeight?: number; trim?: { pad: number; minHeight: number }; fitWidth?: number; outPath?: string };
export type ImageResult = { id: number; ok: true; width: number; height: number; fullWidth: number; fullHeight: number; type: string; base64: string; drawnBottom?: number } | { id: number; ok: false; error: string };
export type ImageShrunk = Extract<ImageResult, { ok: true }>;

export const ALPHA_TYPES = new Set(["image/png", "image/gif", "image/webp", "image/avif"]);
export const PASS_BYTES = 320 * 1024;
/** The last row (exclusive) that differs from the top-left background pixel: where drawn content ends. */
export const drawnBottom = (rgba: Uint8Array, width: number, height: number): number => {
  if (width <= 0 || height <= 0 || rgba.length < 4) return 0;
  const r = rgba[0]!;
  const g = rgba[1]!;
  const b = rgba[2]!;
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

/** The worker's job on the engine's image natives (decode, crop, resize and encode off the JS thread). */
export async function shrinkOnEngine(image: EngineNative["image"], job: Omit<ImageJob, "id">): Promise<ImageShrunk | null> {
  let source: string | Uint8Array = job.path ?? Buffer.from(job.base64 ?? "", "base64");
  let drawn: number | undefined;
  if (job.trim) {
    const trimmed = await image.transformAsync(source, { trimBottom: { pad: job.trim.pad, minHeight: job.trim.minHeight, tolerance: 18 } }, { format: "png" });
    drawn = trimmed.drawn;
    source = new Uint8Array(trimmed.data);
  }
  const size = typeof source === "string" ? statSync(source).size : source.length;
  const info = image.probe(source);
  if (!info) return null;
  const turned = info.orientation >= 5 && info.orientation <= 8;
  const w = turned ? info.height : info.width;
  const h = turned ? info.width : info.height;
  const cropHeight = job.cropHeight;
  const cropped = cropHeight && cropHeight < h ? Math.max(1, Math.round(cropHeight)) : h;
  const scale = Math.min(1, job.fitWidth ? job.fitWidth / Math.max(w, 1) : job.longEdge / Math.max(w, cropped, 1));
  const width = scale < 1 ? Math.max(1, Math.round(w * scale)) : w;
  const height = scale < 1 ? Math.max(1, Math.round(cropped * scale)) : cropped;
  const ops = {
    ...(cropped < h ? { crop: { x: 0, y: 0, width: w, height: cropped } } : {}),
    ...(scale < 1 ? { resize: { width, height, fit: "fill" as const } } : {}),
  };
  const jpeg = async () => new Uint8Array(await image.transformAsync(source, ops, { format: "jpeg", quality: Math.round(job.quality * 100) }));
  let type: string;
  let out: Uint8Array;
  if (scale === 1 && cropped === h && size <= PASS_BYTES && (job.type === "image/png" || job.type === "image/gif")) {
    type = job.type || "image/jpeg";
    out = typeof source === "string" ? readFileSync(source) : source;
  } else if (ALPHA_TYPES.has(job.type)) {
    const png = new Uint8Array(await image.transformAsync(source, ops, { format: "png" }));
    if (png.length <= PASS_BYTES * 1.5) {
      type = "image/png";
      out = png;
    } else {
      type = "image/jpeg";
      out = await jpeg();
    }
  } else {
    type = "image/jpeg";
    out = await jpeg();
  }
  let base64 = "";
  if (job.outPath) writeFileSync(job.outPath, out, { mode: 0o600 });
  else base64 = Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("base64");
  return { id: 0, ok: true, width, height, fullWidth: w, fullHeight: cropped, type, base64, ...(drawn !== undefined ? { drawnBottom: drawn } : {}) };
}