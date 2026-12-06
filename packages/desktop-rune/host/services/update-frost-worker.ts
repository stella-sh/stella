import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { FROST_BLUR, isDark, tintFrost } from "./update-frost";

type Photon = typeof import("@silvia-odwyer/photon-node");

declare const self: Worker;

const photon = (): Photon =>
  createRequire(path.join(import.meta.dir, "../../package.json"))("@silvia-odwyer/photon-node") as Photon;

self.onmessage = (e: MessageEvent<{ file: string; scale: number }>) => {
  try {
    const p = photon();
    const full = p.PhotonImage.new_from_byteslice(readFileSync(e.data.file));
    const thumb = p.resize(full, 16, 10, p.SamplingFilter.Triangle);
    const px = thumb.get_raw_pixels();
    thumb.free();
    const dark = isDark(px);
    self.postMessage({ dark });

    const w = full.get_width();
    const h = full.get_height();
    const quarter = p.resize(full, Math.max(1, Math.round(w / 4)), Math.max(1, Math.round(h / 4)), p.SamplingFilter.Triangle);
    full.free();
    p.gaussian_blur(quarter, Math.max(1, Math.round((FROST_BLUR * e.data.scale) / 4)));
    const half = p.resize(quarter, Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)), p.SamplingFilter.Triangle);
    quarter.free();
    const raw = half.get_raw_pixels();
    tintFrost(raw, dark);
    const tinted = new p.PhotonImage(raw, half.get_width(), half.get_height());
    half.free();
    const jpeg = tinted.get_bytes_jpeg(90);
    tinted.free();
    self.postMessage({ jpeg, dark });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
