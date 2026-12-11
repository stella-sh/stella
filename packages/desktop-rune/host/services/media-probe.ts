// The offscreen media probe. main/services/offscreen-media-probe.ts plays the clip
// in a hidden page from `stella-media:`; WebKitGTK's media player takes no custom scheme,
// so the engine reads the clip with Rune's own decoder (the one its `<video>` plays with) and
// that page stays the fallback for what that decoder doesn't open.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { engine } from "../bridge";
import { pageMediaDurationMs, pageVideoPoster } from "../../main/services/offscreen-media-probe.ts";


let posters = 0;

export const offscreenVideoPoster = async (
  filePath: string,
  boxWidth: number,
  boxHeight: number,
): Promise<string | null> => {
  const out = path.join(os.tmpdir(), `stella-rune-poster-${process.pid}-${(posters += 1)}.jpg`);
  try {
    const probed = await engine.media.probe(filePath, { width: Math.round(boxWidth), height: Math.round(boxHeight), out });
    if (probed.poster) return `data:image/jpeg;base64,${(await fs.readFile(probed.poster)).toString("base64")}`;
  } catch {
    // Rune's decoder can't open it: the page may.
  } finally {
    await fs.rm(out, { force: true });
  }
  return await pageVideoPoster(filePath, boxWidth, boxHeight);
};

export const offscreenMediaDurationMs = async (filePath: string): Promise<number | null> => {
  const probed = await engine.media.probe(filePath).catch(() => null);
  const ms = probed && Number.isFinite(probed.duration) ? Math.round(probed.duration * 1000) : 0;
  return ms > 0 ? ms : await pageMediaDurationMs(filePath);
};
